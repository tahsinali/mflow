import { test, expect, beforeEach } from 'vitest'
import { connectDB } from './db'
import PoDraft from './models/PoDraft'
import ClientSkuMapping from './models/ClientSkuMapping'
import { findGstInclusive, normalizeGstInclusivePrices } from './services/poPriceGst'

// Hyperpure prints a basic cost (68.57) and a GST-inclusive Landing Rate (72.00); the PDF reader picks
// either. Whatever it picks, the stored PO price must be the ex-tax one — the invoice adds GST on top.
const ORG = 'po-price-gst'
const GST = '29AAACZ8867B1ZW'
const ln = (clientSku: string, unitPrice: number | null, gstRate: number | null = 5) =>
  ({ clientSku, description: 'x', qty: 10, unitPrice, gstRate })

beforeEach(async () => { await connectDB() })

test('pure: inclusive price against a held ex-tax price is brought down; ex-tax and unknown pass', () => {
  const known = new Map([['A', [68.57]], ['B', [106.43, 111.75]], ['C', [72]]])
  expect(findGstInclusive([ln('A', 72)], known)).toEqual([{ clientSku: 'A', from: 72, to: 68.57, gstRate: 5 }])
  expect(findGstInclusive([ln('A', 68.57)], known)).toEqual([])
  expect(findGstInclusive([ln('B', 111.75)], known)[0]?.to).toBe(106.43)     // polluted history, one clean read
  expect(findGstInclusive([ln('C', 72)], known)).toEqual([])                   // only inclusive history: undecidable
  expect(findGstInclusive([ln('Z', 72)], known)).toEqual([])                   // first PO for the SKU
  expect(findGstInclusive([ln('A', 70)], known)).toEqual([])                   // a real price change
  expect(findGstInclusive([ln('A', 72, null)], known)).toEqual([])             // no GST rate read
})

test('reads history from earlier POs of the same client and rewrites the line in place', async () => {
  await PoDraft.create({ orgId: ORG, clientGstin: GST, clientName: 'Hyperpure', status: 'completed', poNumber: 'P1', lines: [], createdBy: 'test',
    sourcePos: [{ poNumber: 'P1', clientGstin: GST, lines: [{ clientSku: '10223805', qty: 5, unitPrice: 68.57, gstRate: 5 }] }] })
  const lines = [ln('10223805', 72), ln('10322830', 51.75)]
  const fixes = await normalizeGstInclusivePrices(ORG, GST, lines)
  expect(fixes.map(f => f.clientSku)).toEqual(['10223805'])
  expect(lines.map(l => l.unitPrice)).toEqual([68.57, 51.75])
})

test('falls back to the SKU master nlc, and never crosses to another client', async () => {
  await ClientSkuMapping.create({ orgId: ORG, clientGstin: GST, clientName: 'Hyperpure', clientSku: '10322831', productLabel: 'Chilli', nlc: 106.43, status: 'confirmed' })
  const mine = [ln('10322831', 111.75)]
  await normalizeGstInclusivePrices(ORG, GST, mine)
  expect(mine[0].unitPrice).toBe(106.43)
  const other = [ln('10322831', 111.75)]
  await normalizeGstInclusivePrices(ORG, '29OTHERCLIENT1Z1', other)
  expect(other[0].unitPrice).toBe(111.75)
})
