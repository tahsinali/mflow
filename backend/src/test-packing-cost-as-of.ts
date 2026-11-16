import { test, expect } from 'vitest'
import mongoose from 'mongoose'
import { connectDB } from './db'
import PackingMaterial from './models/PackingMaterial'
import MaterialBom from './models/MaterialBom'
import MaterialLedger from './models/MaterialLedger'
import { packingCostPerUnit } from './services/mis'

// MIS packing ₹ is priced as at the period's end: the latest priced receipt by then, else the catalog price.
const ORG = 'pack-asof'
const at = (d: string) => new Date(`${d}T06:00:00Z`)
async function receipt(materialId: any, unitCost: number | undefined, day: string, poId?: any, delta = 100, reason: 'receipt' | 'receipt_reversal' = 'receipt') {
  const r = await MaterialLedger.create({ orgId: ORG, materialId, delta, reason, unitCost, poId, createdBy: 'qa' })
  await MaterialLedger.collection.updateOne({ _id: r._id }, { $set: { createdAt: at(day) } })   // backdate
}

test('packing ₹ per unit: catalog price until a priced receipt; a later receipt does not restate an earlier month', async () => {
  await connectDB()
  const pouch = await PackingMaterial.create({ orgId: ORG, category: 'blank_pouch', name: 'Pouch', tracking: 'manual', unitCost: 2, createdBy: 'qa' })
  const label = await PackingMaterial.create({ orgId: ORG, category: 'front_label', name: 'Label', tracking: 'manual', unitCost: 0.5, createdBy: 'qa' })
  await MaterialBom.create({ orgId: ORG, productSku: 'SKU-A', lines: [{ materialId: pouch._id, qty: 1 }, { materialId: label._id, qty: 2 }], updatedBy: 'qa' })

  expect(await packingCostPerUnit(ORG, 'SKU-A', new Map(), at('2026-09-30'))).toBe(3)        // 2 + 2×0.5 (catalog)
  await receipt(pouch._id, 2.4, '2026-10-05', new mongoose.Types.ObjectId())
  await receipt(pouch._id, undefined, '2026-10-06')                                          // no price: ignored
  expect(await packingCostPerUnit(ORG, 'SKU-A', new Map(), at('2026-09-30'))).toBe(3)        // September unchanged
  expect(await packingCostPerUnit(ORG, 'SKU-A', new Map(), at('2026-10-31'))).toBeCloseTo(3.4) // 2.4 + 1
  // A receipt reversed later sets no price.
  const po = new mongoose.Types.ObjectId()
  await receipt(pouch._id, 9, '2026-10-20', po)
  await receipt(pouch._id, undefined, '2026-10-21', po, -100, 'receipt_reversal')
  expect(await packingCostPerUnit(ORG, 'SKU-A', new Map(), at('2026-10-31'))).toBeCloseTo(3.4)
  // One cache across two months (the MIS compare month) keeps them apart.
  const cache = new Map<string, number>()
  expect(await packingCostPerUnit(ORG, 'SKU-A', cache, at('2026-09-30'))).toBe(3)
  expect(await packingCostPerUnit(ORG, 'SKU-A', cache, at('2026-10-31'))).toBeCloseTo(3.4)
})

test('a packing change costs from its start date: earlier dispatches keep the old list, the same month or not', async () => {
  await connectDB()
  const O = 'pack-dated'
  const black = await PackingMaterial.create({ orgId: O, category: 'blank_pouch', name: 'Black pouch', tracking: 'manual', unitCost: 8.644, createdBy: 'qa' })
  const front = await PackingMaterial.create({ orgId: O, category: 'front_label', name: 'Front', tracking: 'manual', unitCost: 3.125, createdBy: 'qa' })
  const back = await PackingMaterial.create({ orgId: O, category: 'back_label', name: 'Back', tracking: 'manual', unitCost: 3.125, createdBy: 'qa' })
  const printed = await PackingMaterial.create({ orgId: O, category: 'printed_pouch', name: 'Printed', tracking: 'manual', unitCost: 3.7, createdBy: 'qa' })
  const from16 = new Date('2026-11-15T18:30:00Z')   // 16 Nov, IST midnight
  await MaterialBom.create({ orgId: O, productSku: 'SH1', updatedBy: 'qa',
    lines: [{ materialId: printed._id, qty: 1 }],
    earlier: [{ until: from16, lines: [{ materialId: black._id, qty: 1 }, { materialId: front._id, qty: 1 }, { materialId: back._id, qty: 1 }] }] })
  const monthEnd = at('2026-11-30')
  const cache = new Map<string, number>()
  expect(await packingCostPerUnit(O, 'SH1', cache, monthEnd, new Date('2026-11-15T12:00:00Z'))).toBeCloseTo(14.894)   // 15 Nov IST: old list
  expect(await packingCostPerUnit(O, 'SH1', cache, monthEnd, from16)).toBeCloseTo(3.7)                                // 16 Nov 00:00 IST: new
  expect(await packingCostPerUnit(O, 'SH1', cache, at('2026-10-31'), at('2026-10-10'))).toBeCloseTo(14.894)           // October untouched
  expect(await packingCostPerUnit(O, 'SH1', cache, monthEnd)).toBeCloseTo(3.7)                                        // no date: current list
  // A SKU that never changed costs the same on any date.
  await MaterialBom.create({ orgId: O, productSku: 'PLAIN', updatedBy: 'qa', lines: [{ materialId: black._id, qty: 1 }] })
  expect(await packingCostPerUnit(O, 'PLAIN', cache, monthEnd, at('2026-01-01'))).toBeCloseTo(8.644)
})
