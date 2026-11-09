import { beforeAll, describe, expect, it } from 'vitest'
import mongoose from 'mongoose'
import { connectDB } from './db'
import { as, makeOrg } from './test/http'
import PoDraft from './models/PoDraft'
import Challan from './models/Challan'
import ClientTerms from './models/ClientTerms'
import Organization from './models/Organization'
import PackingMaterial from './models/PackingMaterial'
import MaterialBom from './models/MaterialBom'
import MaterialLedger from './models/MaterialLedger'
import { commitGrn } from './services/grnReceipt'
import { PACKING_BACKFLUSH_FROM, syncChallanPacking } from './services/packingBackflush'

// Packing stock follows what shipped: dispatched units x BOM, once per challan, corrected by amends, and never for
// units a job's pack tally already deducted.

const op = (org: string) => ({ roles: ['plant_manager'], orgId: org })
const GST = '29VERIFY0001Z5'
const SKU = '783207'

const seedOrg = async () => {
  const org = await makeOrg()
  await Organization.updateOne({ slug: org }, { $set: { company: { legalName: 'Rainier Foods', gstin: '29AANCR7941R1Z5' } } })
  await ClientTerms.create({ orgId: org, clientGstin: GST, clientName: 'MOKSH', createdBy: 'seed' })
  return org
}
const mat = (org: string, name: string) => PackingMaterial.create({ orgId: org, category: 'jar_label', name, tracking: 'derived', unit: 'pcs', createdBy: 'seed' })
const seedBom = async (org: string, sku = SKU) => {
  const pouch = await mat(org, `pouch-${sku}`), label = await mat(org, `label-${sku}`), alt = await mat(org, `alt-${sku}`)
  await MaterialBom.create({ orgId: org, productSku: sku, updatedBy: 'seed', lines: [
    { materialId: pouch._id, qty: 1 }, { materialId: label._id, qty: 2 }, { materialId: alt._id, qty: 1, isDefault: false },
  ] })
  return { pouch, label, alt }
}
const seedPo = (org: string, poNumber: string, qty = 100) => PoDraft.create({
  orgId: org, poNumber, clientGstin: GST, clientName: 'MOKSH', createdBy: 'seed', status: 'created',
  sourcePos: [{ poNumber, clientGstin: GST, lines: [{ clientSku: SKU, qty, unitPrice: 100, hsn: '11010000', gstRate: 5 }] }],
  lines: [{ clientSku: SKU, qty, productLabel: 'Atta 5Kg', packSizeGrams: 5000 }],
})
const onHand = async (org: string, id: any) =>
  (await MaterialLedger.find({ orgId: org, materialId: id }).lean() as any[]).reduce((s, r) => s + r.delta, 0)
const challan = (org: string, extra: Record<string, unknown> = {}, line: Record<string, unknown> = {}) => Challan.create({
  orgId: org, clientGstin: GST, poNumbers: ['X'], status: 'dispatched', dispatchedAt: new Date(), createdBy: 'seed',
  lines: [{ clientSku: SKU, dispatchedUnits: 10, ...line }], ...extra,
})

describe('packing backflush', () => {
  beforeAll(async () => { await connectDB() })

  it('a dispatch deducts units x BOM for default lines only, dated when the goods left', async () => {
    const org = await seedOrg()
    const { pouch, label, alt } = await seedBom(org)
    const at = new Date('2026-11-01T06:00:00Z')
    const c = await challan(org, { dispatchedAt: at })
    await syncChallanPacking(org, c._id)
    expect(await onHand(org, pouch._id)).toBe(-10)
    expect(await onHand(org, label._id)).toBe(-20)
    expect(await onHand(org, alt._id)).toBe(0)
    const row = await MaterialLedger.findOne({ orgId: org, materialId: pouch._id }).lean() as any
    expect(row.reason).toBe('consumption')
    expect(String(row.challanId)).toBe(String(c._id))
    expect(new Date(row.createdAt).toISOString()).toBe(at.toISOString())
  })

  it('running again posts nothing', async () => {
    const org = await seedOrg()
    const { pouch } = await seedBom(org)
    const c = await challan(org)
    await syncChallanPacking(org, c._id)
    await syncChallanPacking(org, c._id)
    expect(await onHand(org, pouch._id)).toBe(-10)
    expect(await MaterialLedger.countDocuments({ orgId: org, materialId: pouch._id })).toBe(1)
  })

  it('a line naming a job is skipped: its tally already deducted', async () => {
    const org = await seedOrg()
    const { pouch } = await seedBom(org)
    const c = await challan(org, {}, { jobId: new mongoose.Types.ObjectId() })
    await syncChallanPacking(org, c._id)
    expect(await onHand(org, pouch._id)).toBe(0)
  })

  it('units packed before the cutover are not deducted again', async () => {
    const org = await seedOrg()
    const { pouch } = await seedBom(org)
    const c = await challan(org, { packingPrepaid: [{ clientSku: SKU, units: 4 }] })
    await syncChallanPacking(org, c._id)
    expect(await onHand(org, pouch._id)).toBe(-6)
  })

  it('skips challans before the cutover, test challans, drafts and SKUs with no BOM', async () => {
    const org = await seedOrg()
    const { pouch } = await seedBom(org)
    for (const c of [
      await challan(org, { dispatchedAt: new Date(PACKING_BACKFLUSH_FROM.getTime() - 1000) }),
      await challan(org, { isTest: true }),
      await challan(org, { status: 'draft' }),
      await challan(org, {}, { clientSku: 'NO-BOM' }),
    ]) await syncChallanPacking(org, c._id)
    expect(await MaterialLedger.countDocuments({ orgId: org })).toBe(0)
    expect(await onHand(org, pouch._id)).toBe(0)
  })

  it('raising an invoice deducts, and amending it corrects the deduction', async () => {
    const org = await seedOrg()
    const { pouch, label } = await seedBom(org)
    await seedPo(org, 'BF-1', 200)
    const r = await as(op(org)).post('/api/challans/po-invoice').send({ poNumber: 'BF-1', clientGstin: GST, lines: [{ clientSku: SKU, units: 120 }] })
    expect(r.status).toBe(200)
    expect(await onHand(org, pouch._id)).toBe(-120)
    const a = await as(op(org)).post(`/api/challans/po-dispatch/${r.body.challanId}/amend`).send({ lines: [{ clientSku: SKU, units: 12 }] })
    expect(a.status).toBe(200)
    expect(await onHand(org, pouch._id)).toBe(-12)
    expect(await onHand(org, label._id)).toBe(-24)
  })

  it('an amend keeps the units forgiven as packed before the cutover', async () => {
    const org = await seedOrg()
    const { pouch } = await seedBom(org)
    await seedPo(org, 'BF-2', 200)
    const r = await as(op(org)).post('/api/challans/po-invoice').send({ poNumber: 'BF-2', clientGstin: GST, lines: [{ clientSku: SKU, units: 50 }] })
    await Challan.updateOne({ _id: r.body.challanId }, { $set: { packingPrepaid: [{ clientSku: SKU, units: 5 }] } })
    await as(op(org)).post(`/api/challans/po-dispatch/${r.body.challanId}/amend`).send({ lines: [{ clientSku: SKU, units: 20 }] })
    expect(await onHand(org, pouch._id)).toBe(-15)
  })

  it('finalizing a job-free draft deducts', async () => {
    const org = await seedOrg()
    const { pouch } = await seedBom(org)
    await seedPo(org, 'BF-3', 200)
    const c = await challan(org, { status: 'draft', poNumbers: ['BF-3'], gstMode: 'intra', dispatchedAt: undefined }, { unitSellPrice: 100, gstRate: 5, hsn: '1101' })
    const r = await as(op(org)).post('/api/challans/finalize').send({ challanIds: [String(c._id)], externalInvoiceNo: 'INV-1' })
    expect(r.status).toBe(200)
    expect(await onHand(org, pouch._id)).toBe(-10)
  })

  it('a dispatch recorded from a GRN deducts', async () => {
    const org = await seedOrg()
    const { pouch } = await seedBom(org)
    await seedPo(org, 'BF-4', 10)
    const r = await commitGrn(org, 'BF-4', GST, { uploadedBy: 'test', fileHash: 'h1', parsedLines: [{ clientSku: SKU, receivedQty: 10 }] } as any, false, { autoDispatch: true })
    expect(r.autoDispatch).toMatchObject({ recorded: true })
    expect(await onHand(org, pouch._id)).toBe(-10)
  })
})
