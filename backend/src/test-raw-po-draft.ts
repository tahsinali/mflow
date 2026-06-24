import { beforeAll, describe, expect, it } from 'vitest'
import mongoose from 'mongoose'
import { connectDB } from './db'
import MaterialPO from './models/MaterialPO'
import RawMaterialLedger from './models/RawMaterialLedger'
import { as, makeRawMaterial } from './test/http'

// WS-4 #13 — auto-suggest raw-material POs from below-par stock, one draft PO per preferred vendor.
const ORG = 'org-rawpo'
const pm = { roles: ['inventory_manager'], orgId: ORG, uid: 'uid-inv' }

beforeAll(async () => { await connectDB() })

describe('raw PO auto-draft from par (#13)', () => {
  it('drafts a PO line for a below-par material with a preferred vendor', async () => {
    const vendorId = new mongoose.Types.ObjectId()
    const mat = await makeRawMaterial(ORG, { varietyKey: 'wheat-po', parLevel: 100, orderMultiple: 10, preferredVendorId: vendorId, active: true })
    await RawMaterialLedger.create({ orgId: ORG, rawMaterialId: mat._id, lotId: 'L1', delta: 20, reason: 'receipt', createdBy: 'seed' })

    const res = await as(pm).post('/api/raw-materials/po/draft')
    expect(res.status).toBe(200)
    expect(res.body.created.length).toBe(1)
    const po = await MaterialPO.findById(res.body.created[0]).lean()
    expect(po!.kind).toBe('raw')
    expect(po!.status).toBe('draft')
    expect(po!.lines).toHaveLength(1)
    expect(po!.lines[0].qtyOrdered).toBe(80) // reach par 100 from 20, rounded to multiple of 10
  })

  it('skips materials at/above par', async () => {
    const mat = await makeRawMaterial(ORG, { varietyKey: 'ragi-ok', parLevel: 50, preferredVendorId: new mongoose.Types.ObjectId(), active: true })
    await RawMaterialLedger.create({ orgId: ORG, rawMaterialId: mat._id, lotId: 'L2', delta: 60, reason: 'receipt', createdBy: 'seed' })
    const res = await as(pm).post('/api/raw-materials/po/draft')
    expect(res.status).toBe(200)
    // No PO line for ragi-ok (60 >= 50); created may be empty for this material's vendor.
    const pos = await MaterialPO.find({ orgId: ORG, kind: 'raw' }).lean()
    const lineMats = pos.flatMap(p => p.lines.map(l => String(l.materialId)))
    expect(lineMats).not.toContain(String(mat._id))
  })
})
