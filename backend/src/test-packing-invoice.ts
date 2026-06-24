import { beforeAll, describe, expect, it } from 'vitest'
import mongoose from 'mongoose'
import { connectDB } from './db'
import PackingInvoiceDraft from './models/PackingInvoiceDraft'
import PackingMaterial from './models/PackingMaterial'
import MaterialLedger from './models/MaterialLedger'
import { as } from './test/http'

// WS-4 #17/#19 — packing-material invoice ingestion: a reviewed invoice confirms into PackingMaterial
// upserts + MaterialLedger receipts (on-hand up immediately; no QC quarantine).

const ORG = 'org-pkinv'
const pm = { roles: ['inventory_manager'], orgId: ORG, uid: 'uid-inv' }

const onHand = async (id: mongoose.Types.ObjectId) =>
  (await MaterialLedger.find({ orgId: ORG, materialId: id }).lean()).reduce((s, r) => s + r.delta, 0)

beforeAll(async () => {
  await connectDB()
})

describe('packing invoice confirm (#17/#19)', () => {
  it('confirms a matched line into a receipt that raises on-hand', async () => {
    const mat = await PackingMaterial.create({ orgId: ORG, name: 'Pouch 1kg', category: 'blank_pouch', tracking: 'manual', createdBy: 'seed' })
    const draft = await PackingInvoiceDraft.create({
      orgId: ORG, invoiceNumber: 'PINV-1', createdBy: 'seed',
      lines: [{ description: 'Pouch 1kg', qty: 500, unit: 'pcs', unitCost: 2, materialId: mat._id, proposedName: 'Pouch 1kg', proposedCategory: 'blank_pouch', isNewMaterial: false }],
    })
    const res = await as(pm).post(`/api/packing-invoices/${draft._id}/confirm`)
    expect(res.status).toBe(200)
    expect(res.body.receipts).toBe(1)
    expect(await onHand(mat._id)).toBe(500)
    expect((await PackingMaterial.findById(mat._id).lean())!.unitCost).toBe(2)
    expect((await PackingInvoiceDraft.findById(draft._id).lean())!.status).toBe('confirmed')
  })

  it('creates a new packing material for an unmatched line', async () => {
    const draft = await PackingInvoiceDraft.create({
      orgId: ORG, invoiceNumber: 'PINV-2', createdBy: 'seed',
      lines: [{ description: 'Front label 1kg', qty: 1000, unit: 'pcs', unitCost: 0.5, materialId: null, proposedName: 'Front label 1kg', proposedCategory: 'front_label', isNewMaterial: true }],
    })
    const res = await as(pm).post(`/api/packing-invoices/${draft._id}/confirm`)
    expect(res.status).toBe(200)
    const created = await PackingMaterial.findOne({ orgId: ORG, name: 'Front label 1kg' }).lean()
    expect(created).toBeTruthy()
    expect(created!.category).toBe('front_label')
    expect(created!.tracking).toBe('manual')
    expect(await onHand(created!._id)).toBe(1000)
  })

  it('rejects a foreign materialId and a nameless new line (all-or-nothing)', async () => {
    const foreign = await PackingMaterial.create({ orgId: 'org-other', name: 'X', category: 'consumable', tracking: 'manual', createdBy: 's' })
    const d1 = await PackingInvoiceDraft.create({ orgId: ORG, invoiceNumber: 'PINV-3', createdBy: 'seed',
      lines: [{ description: 'x', qty: 1, materialId: foreign._id, proposedName: 'x', proposedCategory: 'consumable', isNewMaterial: false }] })
    expect((await as(pm).post(`/api/packing-invoices/${d1._id}/confirm`)).body.error).toBe('material_not_found')

    const d2 = await PackingInvoiceDraft.create({ orgId: ORG, invoiceNumber: 'PINV-4', createdBy: 'seed',
      lines: [{ description: 'y', qty: 1, materialId: null, proposedName: '', proposedCategory: 'consumable', isNewMaterial: true }] })
    expect((await as(pm).post(`/api/packing-invoices/${d2._id}/confirm`)).body.error).toBe('name_required')
    // d2 wrote nothing
    expect(await PackingMaterial.countDocuments({ orgId: ORG, name: 'y' })).toBe(0)
  })

  it('discards a review draft', async () => {
    const draft = await PackingInvoiceDraft.create({ orgId: ORG, invoiceNumber: 'PINV-5', createdBy: 'seed', lines: [] })
    expect((await as(pm).post(`/api/packing-invoices/${draft._id}/discard`)).status).toBe(200)
    expect((await PackingInvoiceDraft.findById(draft._id).lean())!.status).toBe('discarded')
  })
})
