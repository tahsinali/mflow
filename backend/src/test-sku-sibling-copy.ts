import { test, expect, beforeEach } from 'vitest'
import { connectDB } from './db'
import ClientSkuMapping from './models/ClientSkuMapping'
import SystemFlag from './models/SystemFlag'
import { determineLine, panOf } from './services/skuDetermination'

const ORG = 'sku-sibling'
const BLR = '29AAFCG9846E1Z7', HYD = '36AAFCG9846E2ZB', OTHER = '29AAACZ8867B1Z1'

beforeEach(async () => {
  delete process.env.ANTHROPIC_API_KEY            // proposeMapping falls back to its heuristic
  await connectDB()
  await ClientSkuMapping.create({ orgId: ORG, clientGstin: BLR, clientName: 'Blinkit', clientSku: '783207', ourSku: 'MS-SHARBATI-1KG',
    productLabel: 'Sharbati Atta 1kg', packSizeGrams: 1000, grainVariety: 'sharbati', nlc: 50, status: 'confirmed' })
})

test('panOf', () => {
  expect(panOf(HYD)).toBe('AAFCG9846E')
  expect(panOf('INTERNAL')).toBeNull()
})

test('new GSTIN of the same company copies the confirmed sibling, catalog code included, no new_sku flag', async () => {
  const r = await determineLine(ORG, HYD, 'Blinkit', '783207', 'SHARBATI ATTA 1KG')
  expect(r.isNew).toBe(false)
  expect(r.mapping.toObject()).toMatchObject({ clientGstin: HYD, ourSku: 'MS-SHARBATI-1KG', productLabel: 'Sharbati Atta 1kg', packSizeGrams: 1000, grainVariety: 'sharbati', nlc: 50, status: 'confirmed', confirmedBy: 'sibling-copy' })
  expect(await SystemFlag.countDocuments({ orgId: ORG, type: 'new_sku' })).toBe(0)
})

test('an existing PENDING row for the new GSTIN is replaced by the sibling copy', async () => {
  await ClientSkuMapping.create({ orgId: ORG, clientGstin: HYD, clientSku: '783207', productLabel: 'AI guess', packSizeGrams: 150, status: 'pending' })
  const r = await determineLine(ORG, HYD, 'Blinkit', '783207', 'x')
  expect(r.mapping.get('status')).toBe('confirmed')
  expect(r.mapping.get('packSizeGrams')).toBe(1000)
})

test('a different company with the same SKU code is NOT a sibling', async () => {
  const r = await determineLine(ORG, OTHER, 'Hyperpure', '783207', 'SHARBATI ATTA 1KG')
  expect(r.isNew).toBe(true)
  expect(r.mapping.get('status')).toBe('pending')
  expect(r.mapping.get('ourSku') ?? null).toBeNull()
})
