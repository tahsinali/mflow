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
import RawMaterial from './models/RawMaterial'
import RawMaterialLedger from './models/RawMaterialLedger'
import GrainLot from './models/GrainLot'
import ProductConfig from './models/ProductConfig'
import ClientSkuMapping from './models/ClientSkuMapping'
import { commitGrn } from './services/grnReceipt'
import { STOCK_BACKFLUSH_FROM, syncChallanFg, syncChallanStock } from './services/dispatchBackflush'
import FinishedGoodsLedger from './models/FinishedGoodsLedger'
import FinishedGoodsLot from './models/FinishedGoodsLot'
import SystemFlag from './models/SystemFlag'
import { recordWhiteLabelReceipt } from './services/finishedGoods'
import { correctProductionRun, openGrainLotsForVariety, recordProductionRun } from './services/production'
import { computeInventoryValuation } from './services/inventoryValuation'

// Stock follows what shipped: dispatched units x BOM and recipe, once per challan, corrected by amends, and never for
// units a job already deducted.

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

describe('dispatch backflush', () => {
  beforeAll(async () => { await connectDB() })

  it('a dispatch deducts units x BOM for default lines only, dated when the goods left', async () => {
    const org = await seedOrg()
    const { pouch, label, alt } = await seedBom(org)
    const at = new Date('2026-11-01T06:00:00Z')
    const c = await challan(org, { dispatchedAt: at })
    await syncChallanStock(org, c._id)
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
    await syncChallanStock(org, c._id)
    await syncChallanStock(org, c._id)
    expect(await onHand(org, pouch._id)).toBe(-10)
    expect(await MaterialLedger.countDocuments({ orgId: org, materialId: pouch._id })).toBe(1)
  })

  it('syncs running at the same time still deduct once, and leave no lock behind', async () => {
    const org = await seedOrg()
    const { pouch } = await seedBom(org)
    const wheat: any = await RawMaterial.create({ orgId: org, name: 'wheat', varietyKey: 'wheat', category: 'grain', active: true, createdBy: 'seed' } as any)
    await ProductConfig.create({ updatedBy: 'seed', orgId: org, productKey: 'flour', yieldPct: 1, rawMaterialId: wheat._id })
    await ClientSkuMapping.create({ orgId: org, clientGstin: GST, clientSku: SKU, grainVariety: 'flour', productLabel: 'X', packSizeGrams: 1000, status: 'confirmed' } as any)
    const c = await challan(org)
    await Promise.all(Array.from({ length: 5 }, () => syncChallanStock(org, c._id)))
    expect(await onHand(org, pouch._id)).toBe(-10)
    const raw = await RawMaterialLedger.find({ orgId: org, rawMaterialId: wheat._id }).lean() as any[]
    expect(raw.reduce((s, r) => s + r.delta, 0)).toBe(-10)
    expect((await Challan.findById(c._id).lean() as any).stockSyncLockAt).toBeUndefined()
  })

  it('a lock left by a crashed sync lapses', async () => {
    const org = await seedOrg()
    const { pouch } = await seedBom(org)
    const c = await challan(org)
    await Challan.updateOne({ _id: c._id }, { $set: { stockSyncLockAt: new Date(Date.now() - 120_000) } })
    await syncChallanStock(org, c._id)
    expect(await onHand(org, pouch._id)).toBe(-10)
  })

  it('a line naming a job is skipped: its tally already deducted', async () => {
    const org = await seedOrg()
    const { pouch } = await seedBom(org)
    const c = await challan(org, {}, { jobId: new mongoose.Types.ObjectId() })
    await syncChallanStock(org, c._id)
    expect(await onHand(org, pouch._id)).toBe(0)
  })

  it('units packed before the cutover are not deducted again', async () => {
    const org = await seedOrg()
    const { pouch } = await seedBom(org)
    const c = await challan(org, { packingPrepaid: [{ clientSku: SKU, units: 4 }] })
    await syncChallanStock(org, c._id)
    expect(await onHand(org, pouch._id)).toBe(-6)
  })

  it('skips challans before the cutover, test challans, drafts and SKUs with no BOM', async () => {
    const org = await seedOrg()
    const { pouch } = await seedBom(org)
    for (const c of [
      await challan(org, { dispatchedAt: new Date(STOCK_BACKFLUSH_FROM.getTime() - 1000) }),
      await challan(org, { isTest: true }),
      await challan(org, { status: 'draft' }),
      await challan(org, {}, { clientSku: 'NO-BOM' }),
    ]) await syncChallanStock(org, c._id)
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

  describe('raw materials', () => {
    const rawOn = async (org: string, id: any) => (await RawMaterialLedger.find({ orgId: org, rawMaterialId: id }).lean() as any[]).reduce((s, r) => s + r.delta, 0)
    const lotOn = async (org: string, lotId: string) => (await RawMaterialLedger.find({ orgId: org, lotId }).lean() as any[]).reduce((s, r) => s + r.delta, 0)
    const seedRaw = async (org: string, varietyKey: string, category = 'grain'): Promise<any> => RawMaterial.create({ orgId: org, name: varietyKey, varietyKey, category, active: true, createdBy: 'seed' } as any)
    const seedLot = async (org: string, m: any, lotId: string, kg: number, created = new Date('2026-08-01')) => {
      await GrainLot.create({ orgId: org, rawMaterialId: m._id, lotId, qtyReceived: kg, status: 'open', receivedBy: 'seed', receivedAt: created, createdAt: created })
      await RawMaterialLedger.create({ orgId: org, rawMaterialId: m._id, lotId, delta: kg, reason: 'receipt', createdBy: 'seed' })
    }
    const link = (org: string, grainVariety: string | null, productionMode = 'in_house', grams = 1000) =>
      ClientSkuMapping.create({ orgId: org, clientGstin: GST, clientSku: SKU, grainVariety, productLabel: 'X', packSizeGrams: grams, productionMode, status: 'confirmed' } as any)

    it('a non-grain SKU draws units x pack kg / yield, oldest lot first', async () => {
      const org = await seedOrg()
      const wheat = await seedRaw(org, 'wheat', 'other')
      await ProductConfig.create({ updatedBy: 'seed', orgId: org, productKey: 'wheat-flour', yieldPct: 0.5, rawMaterialId: wheat._id })
      await seedLot(org, wheat, 'OLD', 15, new Date('2026-07-01'))
      await seedLot(org, wheat, 'NEW', 100, new Date('2026-08-01'))
      await link(org, 'wheat-flour')
      const c = await challan(org)
      await syncChallanStock(org, c._id)
      expect(await rawOn(org, wheat._id)).toBe(95)  // 10 units x 1kg / 0.5 = 20kg
      expect(await lotOn(org, 'OLD')).toBe(0)
      expect(await lotOn(org, 'NEW')).toBe(95)
      expect((await GrainLot.findOne({ orgId: org, lotId: 'OLD' }).lean() as any).status).toBe('exhausted')
      await syncChallanStock(org, c._id)
      expect(await rawOn(org, wheat._id)).toBe(95)
    })

    it('an assembled SKU draws its additive directly and its flour through the flour product', async () => {
      const org = await seedOrg()
      const chana = await seedRaw(org, 'roasted-chana'), sugar = await seedRaw(org, 'sugar', 'additive')
      await ProductConfig.create({ updatedBy: 'seed', orgId: org, productKey: 'sattu', yieldPct: 0.5, rawMaterialId: chana._id })
      await ProductConfig.create({ updatedBy: 'seed', orgId: org, productKey: 'drink', productType: 'blend', yieldPct: 1, blendRecipe: [
        { kind: 'grain', ref: 'sattu', fraction: 0.5 }, { kind: 'additive', ref: String(sugar._id), fraction: 0.5 },
      ] })
      await link(org, 'drink')
      await syncChallanStock(org, (await challan(org))._id)
      expect(await rawOn(org, chana._id)).toBe(-10)  // 10kg x 0.5 / 0.5
      expect(await rawOn(org, sugar._id)).toBe(-5)   // 10kg x 0.5, no yield
    })

    it('grain comes off the material but leaves real lots for the miller to name', async () => {
      const org = await seedOrg()
      const wheat = await seedRaw(org, 'wheat')
      await ProductConfig.create({ updatedBy: 'seed', orgId: org, productKey: 'flour', yieldPct: 1, rawMaterialId: wheat._id })
      await seedLot(org, wheat, 'L1', 100)
      await link(org, 'flour')
      await syncChallanStock(org, (await challan(org))._id)
      expect(await rawOn(org, wheat._id)).toBe(90)
      expect(await lotOn(org, 'L1')).toBe(100)
      expect((await GrainLot.findOne({ orgId: org, lotId: 'L1' }).lean() as any).status).toBe('open')
    })

    it('a milling run names its lot without taking the grain off stock a second time', async () => {
      const org = await seedOrg()
      const wheat = await seedRaw(org, 'wheat')
      await ProductConfig.create({ updatedBy: 'seed', orgId: org, productKey: 'flour', yieldPct: 1, rawMaterialId: wheat._id })
      await seedLot(org, wheat, 'L1', 100)
      await link(org, 'flour')
      const lot = await GrainLot.findOne({ orgId: org, lotId: 'L1' }).lean() as any
      await syncChallanStock(org, (await challan(org))._id)
      const run = await recordProductionRun(org, 'u1', { variety: 'flour', grainLotId: String(lot._id), grainUsedKg: 10, flourKg: 9, chokerKg: 1, drumCount: 1, plannedForDay: '2026-11-09' } as any)
      expect(await rawOn(org, wheat._id)).toBe(90)
      expect(await lotOn(org, 'L1')).toBe(90)
      await correctProductionRun(org, 'u1', String(run._id), { grainUsedKg: 20, flourKg: 18, chokerKg: 2 })
      expect(await rawOn(org, wheat._id)).toBe(90)
      expect(await lotOn(org, 'L1')).toBe(80)
    })

    it('the picker hides a seed lot in the red, and value nets it off the real lots', async () => {
      const org = await seedOrg()
      const wheat = await seedRaw(org, 'wheat')
      await ProductConfig.create({ updatedBy: 'seed', orgId: org, productKey: 'flour', yieldPct: 1, rawMaterialId: wheat._id })
      await seedLot(org, wheat, 'L1', 100)
      await GrainLot.updateOne({ orgId: org, lotId: 'L1' }, { $set: { unitCost: 10 } })
      await link(org, 'flour')
      await syncChallanStock(org, (await challan(org, {}, { dispatchedUnits: 30 }))._id)
      expect((await openGrainLotsForVariety(org, 'flour')).map(l => l.lotId)).toEqual(['L1'])
      expect(await rawOn(org, wheat._id)).toBe(70)
      const v = await computeInventoryValuation(org)
      const row = (v as any).categories.raw.items.find((i: any) => String(i.materialId) === String(wheat._id)) as any
      expect(row.onHand).toBe(70)
      expect(row.value).toBe(700)
    })

    it('what the lots cannot cover lands on the seed lot, never a real lot', async () => {
      const org = await seedOrg()
      const wheat = await seedRaw(org, 'wheat', 'other')
      await ProductConfig.create({ updatedBy: 'seed', orgId: org, productKey: 'flour', yieldPct: 1, rawMaterialId: wheat._id })
      await seedLot(org, wheat, 'L1', 4)
      await link(org, 'flour')
      await syncChallanStock(org, (await challan(org))._id)
      expect(await lotOn(org, 'L1')).toBe(0)
      expect(await rawOn(org, wheat._id)).toBe(-6)
    })

    it('an amend gives material back to the lot it came from', async () => {
      const org = await seedOrg()
      const wheat = await seedRaw(org, 'wheat', 'other')
      await ProductConfig.create({ updatedBy: 'seed', orgId: org, productKey: 'flour', yieldPct: 1, rawMaterialId: wheat._id })
      await seedLot(org, wheat, 'L1', 100)
      await link(org, 'flour')
      const c = await challan(org)
      await syncChallanStock(org, c._id)
      expect(await lotOn(org, 'L1')).toBe(90)
      await Challan.updateOne({ _id: c._id }, { $set: { 'lines.0.dispatchedUnits': 4 } })
      await syncChallanStock(org, c._id)
      expect(await lotOn(org, 'L1')).toBe(96)
    })

    it('outsourced goods and units packed before the cutover draw nothing', async () => {
      const org = await seedOrg()
      const wheat = await seedRaw(org, 'wheat')
      await ProductConfig.create({ updatedBy: 'seed', orgId: org, productKey: 'flour', yieldPct: 1, rawMaterialId: wheat._id })
      await link(org, 'flour')
      await syncChallanStock(org, (await challan(org, { packingPrepaid: [{ clientSku: SKU, units: 10 }] }))._id)
      expect(await rawOn(org, wheat._id)).toBe(0)
      await ClientSkuMapping.updateOne({ orgId: org, clientSku: SKU }, { $set: { productionMode: 'outsourced' } })
      await syncChallanStock(org, (await challan(org))._id)
      expect(await rawOn(org, wheat._id)).toBe(0)
    })
  })
  describe('bought-in finished goods', () => {
    const fgOn = async (org: string, lotId: any) => (await FinishedGoodsLedger.find({ orgId: org, lotId }).lean() as any[]).reduce((s, r) => s + r.delta, 0)
    const outsourced = (org: string) => ClientSkuMapping.create({ orgId: org, clientGstin: GST, clientSku: SKU, grainVariety: null, productLabel: 'Oil 1Kg', packSizeGrams: 1000, productionMode: 'outsourced', status: 'confirmed' } as any)
    const receive = (org: string, qty: number, receivedAt: Date) => recordWhiteLabelReceipt(org, { clientSku: SKU, productLabel: 'Oil 1Kg', qty, batchCode: `B-${receivedAt.getTime()}`, receivedAt }, 'seed')

    it('a dispatch takes units off the white-label lots, oldest receipt first, dated when the goods left', async () => {
      const org = await seedOrg()
      await outsourced(org)
      const old = await receive(org, 6, new Date('2026-10-01')), nu = await receive(org, 50, new Date('2026-11-01'))
      const at = new Date('2026-11-05T06:00:00Z')
      const c = await challan(org, { dispatchedAt: at })
      await syncChallanStock(org, c._id)
      expect(await fgOn(org, old._id)).toBe(0)
      expect(await fgOn(org, nu._id)).toBe(46)
      const row = await FinishedGoodsLedger.findOne({ orgId: org, lotId: nu._id, reason: 'dispatched' }).lean() as any
      expect(String(row.challanId)).toBe(String(c._id))
      expect(new Date(row.createdAt).toISOString()).toBe(at.toISOString())
      await syncChallanStock(org, c._id)
      await syncChallanFg(org, c._id)
      expect(await fgOn(org, nu._id)).toBe(46)
    })

    it('an amend gives units back; an increase takes more', async () => {
      const org = await seedOrg()
      await outsourced(org)
      const lot = await receive(org, 50, new Date('2026-11-01'))
      const c = await challan(org)
      await syncChallanStock(org, c._id)
      await Challan.updateOne({ _id: c._id }, { $set: { 'lines.0.dispatchedUnits': 3 } })
      await syncChallanStock(org, c._id)
      expect(await fgOn(org, lot._id)).toBe(47)
      await Challan.updateOne({ _id: c._id }, { $set: { 'lines.0.dispatchedUnits': 12 } })
      await syncChallanStock(org, c._id)
      expect(await fgOn(org, lot._id)).toBe(38)
    })

    it('never goes negative: the uncovered units raise one flag, and are taken once stock is received', async () => {
      const org = await seedOrg()
      await outsourced(org)
      const lot = await receive(org, 4, new Date('2026-11-01'))
      const c = await challan(org)
      await syncChallanStock(org, c._id)
      await syncChallanStock(org, c._id)
      expect(await fgOn(org, lot._id)).toBe(0)
      const flags = await SystemFlag.find({ orgId: org, type: 'fg_dispatch_no_stock' }).lean() as any[]
      expect(flags).toHaveLength(1)
      expect(flags[0].payload.uncovered).toBe(6)
      const more = await receive(org, 20, new Date('2026-11-03'))
      await syncChallanFg(org, c._id)
      expect(await fgOn(org, more._id)).toBe(14)
    })

    it('in-house SKUs and job lines leave FG alone; the FG-only sync posts no packing', async () => {
      const org = await seedOrg()
      const { pouch } = await seedBom(org)
      const lot = await receive(org, 50, new Date('2026-11-01'))
      await syncChallanStock(org, (await challan(org))._id)  // no outsourced mapping
      expect(await fgOn(org, lot._id)).toBe(50)
      await outsourced(org)
      await syncChallanStock(org, (await challan(org, {}, { jobId: new mongoose.Types.ObjectId() }))._id)
      expect(await fgOn(org, lot._id)).toBe(50)
      const before = await onHand(org, pouch._id)
      await syncChallanFg(org, (await challan(org))._id)
      expect(await fgOn(org, lot._id)).toBe(40)
      expect(await onHand(org, pouch._id)).toBe(before)
      expect(await FinishedGoodsLot.countDocuments({ orgId: org })).toBe(1)
    })

    it('raising an invoice takes bought-in stock', async () => {
      const org = await seedOrg()
      await outsourced(org)
      const lot = await receive(org, 200, new Date('2026-11-01'))
      await seedPo(org, 'BF-FG', 200)
      const r = await as(op(org)).post('/api/challans/po-invoice').send({ poNumber: 'BF-FG', clientGstin: GST, lines: [{ clientSku: SKU, units: 30 }] })
      expect(r.status).toBe(200)
      expect(await fgOn(org, lot._id)).toBe(170)
    })
  })
})
