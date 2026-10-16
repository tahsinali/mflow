import { test, expect, beforeEach } from 'vitest'
import { connectDB } from './db'
import ClientSkuMapping from './models/ClientSkuMapping'
import SystemFlag from './models/SystemFlag'
import { determineLine, resolveNewSkuFlags } from './services/skuDetermination'

// A pending SKU seen on many POs must raise ONE new_sku flag, and confirming it must close that flag —
// otherwise "needs confirmation" keeps growing after everything is confirmed (478 open on 2026-10-16).
const ORG = 'sku-flag-lifecycle'
const GST = '29AAACZ8867B1ZW'

beforeEach(async () => {
  delete process.env.ANTHROPIC_API_KEY
  await connectDB()
})

test('a still-pending SKU seen again raises no second new_sku flag', async () => {
  await determineLine(ORG, GST, 'Hyperpure', '10223805', 'Sharbati Atta 1kg')
  await determineLine(ORG, GST, 'Hyperpure', '10223805', 'Sharbati Atta 1kg')
  await determineLine(ORG, GST, 'Hyperpure', '10223805', 'Sharbati Atta 1kg')
  expect(await SystemFlag.countDocuments({ orgId: ORG, type: 'new_sku', status: 'open' })).toBe(1)
})

test('confirming closes the open new_sku flag for that GSTIN+SKU only', async () => {
  await determineLine(ORG, GST, 'Hyperpure', '10223805', 'Sharbati Atta 1kg')
  await determineLine(ORG, GST, 'Hyperpure', '10322830', 'Turmeric 100g')
  await ClientSkuMapping.updateOne({ orgId: ORG, clientGstin: GST, clientSku: '10223805' }, { $set: { status: 'confirmed' } })
  await resolveNewSkuFlags(ORG, GST, '10223805', 'uid-1')
  const open = await SystemFlag.find({ orgId: ORG, type: 'new_sku', status: 'open' }).lean() as any[]
  expect(open.map(f => f.payload.clientSku)).toEqual(['10322830'])
  const closed = await SystemFlag.findOne({ orgId: ORG, type: 'new_sku', 'payload.clientSku': '10223805' }).lean() as any
  expect(closed).toMatchObject({ status: 'resolved', resolvedBy: 'uid-1' })
})

test('a sibling copy closes the flag left from when it was pending', async () => {
  const HYD = '36AAACZ8867B1Z1'
  await determineLine(ORG, HYD, 'Hyperpure', '10223805', 'Sharbati Atta 1kg')       // pending + flag
  await ClientSkuMapping.create({ orgId: ORG, clientGstin: GST, clientName: 'Hyperpure', clientSku: '10223805',
    productLabel: 'Sharbati Atta 1kg', packSizeGrams: 1000, grainVariety: 'sharbati', status: 'confirmed' })
  const r = await determineLine(ORG, HYD, 'Hyperpure', '10223805', 'Sharbati Atta 1kg')
  expect(r.mapping.get('status')).toBe('confirmed')
  expect(await SystemFlag.countDocuments({ orgId: ORG, type: 'new_sku', status: 'open' })).toBe(0)
})

test('a GST-inclusive landing rate read as unitPrice is brought back to the ex-tax price', async () => {
  const { flagUnverifiedPrices } = await import('./services/poParse')
  // Hyperpure Sharbati 1kg: basic 68.57, landing 72.00 at 5%; printed net amount for 12 units = 822.84.
  const [l] = flagUnverifiedPrices([{ clientSku: '10223805', description: 'Sharbati', qty: 12, unitPrice: 72, gstRate: 5, lineTotal: 822.84 }])
  expect(l).toMatchObject({ unitPrice: 68.57, priceUnverified: false })
  const [ok] = flagUnverifiedPrices([{ clientSku: '10223805', description: 'Sharbati', qty: 12, unitPrice: 68.57, gstRate: 5, lineTotal: 822.84 }])
  expect(ok).toMatchObject({ unitPrice: 68.57, priceUnverified: false })
})
