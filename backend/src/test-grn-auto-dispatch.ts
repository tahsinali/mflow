import { beforeAll, describe, expect, it } from 'vitest'
import { connectDB } from './db'
import { makeOrg } from './test/http'
import PoDraft from './models/PoDraft'
import Challan from './models/Challan'
import PoCloseout from './models/PoCloseout'
import ProductionJob from './models/ProductionJob'
import { commitGrn } from './services/grnReceipt'
import { recognizeDispatchFromGrn } from './services/grnDispatchRecognition'

async function seedPo(org: string, po: string, gstin = 'G1') {
  await PoDraft.create({
    orgId: org, poNumber: po, clientName: 'Moksh', clientGstin: gstin, createdBy: 'seed', status: 'review', createdJobIds: [],
    sourcePos: [{ poNumber: po, clientGstin: gstin, lines: [
      { clientSku: 'S1', qty: 10, unitPrice: 100, gstRate: 5, hsn: 'H1' },
      { clientSku: 'S2', qty: 4, unitPrice: 50, gstRate: 5, hsn: 'H2' },
    ] }],
  })
}
const ON = { autoDispatch: true }
const grn = (hash: string, lines = [{ clientSku: 'S1', receivedQty: 10 }, { clientSku: 'S2', receivedQty: 4 }]) =>
  ({ uploadedBy: 'test', fileHash: hash, parsedLines: lines })

describe('filing a GRN for a PO with no dispatch on record records the dispatch automatically', () => {
  beforeAll(async () => { await connectDB() })

  it('records the dispatch from the order lines and closes the PO when that ships the whole order', async () => {
    const org = await makeOrg()
    await seedPo(org, 'PO-1')
    const r = await commitGrn(org, 'PO-1', 'G1', grn('h1'), false, ON)
    expect(r.ok).toBe(true)
    expect(r.autoDispatch).toEqual({ recorded: true, units: 14, closed: true })
    const ch = await Challan.findOne({ orgId: org, poNumbers: 'PO-1' }).lean() as any
    expect(ch.externalInvoiceNo).toBe('GRNDISP-PO-1')
    expect(ch.status).toBe('reconciled')
    const co = await PoCloseout.findOne({ orgId: org, poNumber: 'PO-1' }).lean() as any
    expect(co.closedBy).toBe('system')
    expect(co.dispatchedUnits).toBe(14)
  })

  it('a second GRN on the same PO records nothing more', async () => {
    const org = await makeOrg()
    await seedPo(org, 'PO-2')
    await commitGrn(org, 'PO-2', 'G1', grn('h2a', [{ clientSku: 'S1', receivedQty: 6 }]), false, ON)
    const r2 = await commitGrn(org, 'PO-2', 'G1', grn('h2b', [{ clientSku: 'S1', receivedQty: 4 }]), false, ON)
    expect(r2.ok).toBe(true)
    expect(r2.autoDispatch?.recorded).toBe(false)
    expect(await Challan.countDocuments({ orgId: org, poNumbers: 'PO-2' })).toBe(1)
  })

  it('leaves a PO alone that already has a dispatch recorded', async () => {
    const org = await makeOrg()
    await seedPo(org, 'PO-3')
    await Challan.collection.insertOne({ orgId: org, clientGstin: 'G1', poNumbers: ['PO-3'], status: 'dispatched', dispatchedAt: new Date(),
      lines: [{ jobId: null, clientSku: 'S1', dispatchedUnits: 10, unitSellPrice: 100, gstRate: 5 }], isTest: false } as any)
    const r = await commitGrn(org, 'PO-3', 'G1', grn('h3'), false, ON)
    expect(r.autoDispatch).toEqual({ recorded: false, reason: 'already_dispatched' })
    expect(await Challan.countDocuments({ orgId: org, poNumbers: 'PO-3' })).toBe(1)
  })

  it('leaves a closed PO alone', async () => {
    const org = await makeOrg()
    await seedPo(org, 'PO-4')
    await PoCloseout.create({ orgId: org, poNumber: 'PO-4', clientGstin: 'G1', closeReason: 'all_dispatched', closedAt: new Date(), orderedUnits: 14, orderedValue: 1200, dispatchedUnits: 0, dispatchedValue: 0 })
    const r = await commitGrn(org, 'PO-4', 'G1', grn('h4'), false, ON)
    expect(r.ok).toBe(true)
    expect(r.autoDispatch).toEqual({ recorded: false, reason: 'po_closed' })
    expect(await Challan.countDocuments({ orgId: org, poNumbers: 'PO-4' })).toBe(0)
  })

  it('leaves a PO alone whose packed production job was never dispatched', async () => {
    const org = await makeOrg()
    await seedPo(org, 'PO-5')
    await ProductionJob.create({ orgId: org, product: 'X', productCategory: 'flour', qty: 10, unit: 'kg', deliveryDeadline: new Date('2026-07-10'), createdBy: 'seed', poNumber: 'PO-5', clientSku: 'S1', clientGstin: 'G1', status: 'completed', packedUnits: 10 })
    const r = await commitGrn(org, 'PO-5', 'G1', grn('h5'), false, ON)
    expect(r.autoDispatch).toEqual({ recorded: false, reason: 'has_production_job' })
    expect(await Challan.countDocuments({ orgId: org, poNumbers: 'PO-5' })).toBe(0)
  })

  it('is off unless the caller asks — a migration or backfill re-filing GRNs records no dispatch', async () => {
    const org = await makeOrg()
    await seedPo(org, 'PO-6')
    const r = await commitGrn(org, 'PO-6', 'G1', grn('h6'))
    expect(r.ok).toBe(true)
    expect(r.autoDispatch).toBeUndefined()
    expect(await Challan.countDocuments({ orgId: org, poNumbers: 'PO-6' })).toBe(0)
  })

  it('two recognitions racing for the same PO book one dispatch, not two', async () => {
    const org = await makeOrg()
    await seedPo(org, 'PO-7')
    await commitGrn(org, 'PO-7', 'G1', grn('h7'))
    const rs = await Promise.all([1, 2, 3].map(() => recognizeDispatchFromGrn(org, 'PO-7', 'G1', 'system')))
    expect(rs.filter(r => r.ok)).toHaveLength(1)
    expect(await Challan.countDocuments({ orgId: org, poNumbers: 'PO-7' })).toBe(1)
  })
})
