import { test, expect, beforeEach } from 'vitest'
import mongoose from 'mongoose'
import { connectDB } from './db'
import MaterialPO from './models/MaterialPO'
import { lastLinePrices } from './services/materialPoLifecycle'
import { makeOrg, makeMaterialPo } from './test/http'

// Prior-price prefetch: lastLinePrices returns each material's most recent PO price, preferring the
// actual cost captured at receipt over the raise estimate, so the PO cart pre-fills from what was
// really last paid.

let orgId: string
beforeEach(async () => { await connectDB(); orgId = await makeOrg() })

const backdate = (id: unknown, iso: string) =>
  MaterialPO.updateOne({ _id: id }, { $set: { createdAt: new Date(iso) } }, { timestamps: false })

test('prefers the newest PO, and the actual received cost over the estimate', async () => {
  const mat = new mongoose.Types.ObjectId()
  const older = await makeMaterialPo(orgId, { kind: 'consumable', status: 'received',
    lines: [{ materialId: mat, qtyOrdered: 5, estUnitCost: 10, gstRate: 12 }] })
  await backdate(older._id, '2026-01-01')
  // newer PO: estimate 20 but actually paid 22 → the 22 wins
  await makeMaterialPo(orgId, { kind: 'consumable', status: 'received',
    lines: [{ materialId: mat, qtyOrdered: 5, estUnitCost: 20, unitCost: 22, gstRate: 18 }] })

  const prices = await lastLinePrices(orgId, 'consumable')
  expect(prices[String(mat)]).toEqual({ cost: 22, gst: 18 })
})

test('falls back to an older PO for items not on the newest one; skips unpriced + other kinds', async () => {
  const onlyOld = new mongoose.Types.ObjectId()
  const rawMat = new mongoose.Types.ObjectId()
  const old = await makeMaterialPo(orgId, { kind: 'consumable', status: 'received',
    lines: [{ materialId: onlyOld, qtyOrdered: 1, estUnitCost: 7, gstRate: 5 }] })
  await backdate(old._id, '2026-02-01')
  // a newer consumable PO that does NOT include onlyOld + an unpriced line
  const unpriced = new mongoose.Types.ObjectId()
  await makeMaterialPo(orgId, { kind: 'consumable', status: 'draft',
    lines: [{ materialId: unpriced, qtyOrdered: 1, gstRate: 0 }] })
  // a raw-kind PO must not leak into the consumable lookup
  await makeMaterialPo(orgId, { kind: 'raw', status: 'received',
    lines: [{ materialId: rawMat, qtyOrdered: 1, estUnitCost: 99, gstRate: 0 }] })

  const prices = await lastLinePrices(orgId, 'consumable')
  expect(prices[String(onlyOld)]).toEqual({ cost: 7, gst: 5 })  // found from the older PO
  expect(prices[String(unpriced)]).toBeUndefined()               // 0/absent price skipped
  expect(prices[String(rawMat)]).toBeUndefined()                 // other kind excluded
})
