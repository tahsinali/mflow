import { beforeAll, describe, expect, it } from 'vitest'
import { connectDB } from './db'
import { makeOrg } from './test/http'
import PoDraft from './models/PoDraft'
import Challan from './models/Challan'
import PoCloseout from './models/PoCloseout'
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
const unitsOn = async (org: string, po: string) => (await Challan.find({ orgId: org, poNumbers: po }).lean() as any[])
  .flatMap(c => c.lines).reduce((m: Record<string, number>, l: any) => ({ ...m, [l.clientSku]: (m[l.clientSku] ?? 0) + l.dispatchedUnits }), {})

describe('a GRN arriving records the dispatch of what it lists, where MFlow has not', () => {
  beforeAll(async () => { await connectDB() })

  it('dispatches the GRN lines and closes the PO when they complete the order', async () => {
    const org = await makeOrg()
    await seedPo(org, 'PO-1')
    const r = await commitGrn(org, 'PO-1', 'G1', grn('h1'), false, ON)
    expect(r.autoDispatch).toMatchObject({ recorded: true, closed: true })
    expect(await unitsOn(org, 'PO-1')).toEqual({ S1: 10, S2: 4 })
    expect((await PoCloseout.findOne({ orgId: org, poNumber: 'PO-1' }).lean() as any).closedBy).toBe('system')
  })

  it('a part delivery dispatches only what arrived and leaves the PO open; the next GRN adds its own', async () => {
    const org = await makeOrg()
    await seedPo(org, 'PO-2')
    const a = await commitGrn(org, 'PO-2', 'G1', grn('h2a', [{ clientSku: 'S1', receivedQty: 6 }]), false, ON)
    expect(a.autoDispatch).toMatchObject({ recorded: true, closed: false, lines: [{ clientSku: 'S1', units: 6 }] })
    const b = await commitGrn(org, 'PO-2', 'G1', grn('h2b', [{ clientSku: 'S1', receivedQty: 4 }, { clientSku: 'S2', receivedQty: 4 }]), false, ON)
    expect(b.autoDispatch).toMatchObject({ recorded: true, closed: true })
    expect(await unitsOn(org, 'PO-2')).toEqual({ S1: 10, S2: 4 })
  })

  it('records nothing when the dispatch was keyed in', async () => {
    const org = await makeOrg()
    await seedPo(org, 'PO-3')
    await Challan.collection.insertOne({ orgId: org, clientGstin: 'G1', poNumbers: ['PO-3'], status: 'dispatched', dispatchedAt: new Date(),
      lines: [{ jobId: null, clientSku: 'S1', dispatchedUnits: 10, unitSellPrice: 100, gstRate: 5 }, { jobId: null, clientSku: 'S2', dispatchedUnits: 4, unitSellPrice: 50, gstRate: 5 }], isTest: false } as any)
    const r = await commitGrn(org, 'PO-3', 'G1', grn('h3'), false, ON)
    expect(r.autoDispatch).toMatchObject({ recorded: false, reason: 'nothing_to_record' })
    expect(await Challan.countDocuments({ orgId: org, poNumbers: 'PO-3' })).toBe(1)
  })

  it('a closed PO gets its dispatch too, and stays closed by whoever closed it', async () => {
    const org = await makeOrg()
    await seedPo(org, 'PO-4')
    await PoCloseout.create({ orgId: org, poNumber: 'PO-4', clientGstin: 'G1', closeReason: 'all_dispatched', closedAt: new Date(), closedBy: 'u1', orderedUnits: 14, orderedValue: 1200, dispatchedUnits: 0, dispatchedValue: 0 })
    const r = await commitGrn(org, 'PO-4', 'G1', grn('h4'), false, ON)
    expect(r.autoDispatch).toMatchObject({ recorded: true, closed: false })
    const co = await PoCloseout.findOne({ orgId: org, poNumber: 'PO-4' }).lean() as any
    expect(co.closedBy).toBe('u1')
    expect(co.dispatchedUnits).toBe(14)
  })

  it('a GRN item not on the PO is reported, not dispatched', async () => {
    const org = await makeOrg()
    await seedPo(org, 'PO-5')
    const r = await commitGrn(org, 'PO-5', 'G1', grn('h5', [{ clientSku: 'S1', receivedQty: 3 }, { clientSku: 'S9', receivedQty: 2 }]), false, ON)
    expect(r.autoDispatch).toMatchObject({ recorded: true, notOnPo: ['S9'], lines: [{ clientSku: 'S1', units: 3 }] })
  })

  it('is off unless the caller asks — a migration or backfill re-filing GRNs records no dispatch', async () => {
    const org = await makeOrg()
    await seedPo(org, 'PO-6')
    const r = await commitGrn(org, 'PO-6', 'G1', grn('h6'))
    expect(r.autoDispatch).toBeUndefined()
    expect(await Challan.countDocuments({ orgId: org, poNumbers: 'PO-6' })).toBe(0)
  })

  it('recordings racing for the same PO dispatch the GRN once, not several times', async () => {
    const org = await makeOrg()
    await seedPo(org, 'PO-7')
    await commitGrn(org, 'PO-7', 'G1', grn('h7'))
    const rs = await Promise.all([1, 2, 3].map(() => recognizeDispatchFromGrn(org, 'PO-7', 'G1', 'system')))
    expect(rs.filter(r => r.ok)).toHaveLength(1)
    expect(await unitsOn(org, 'PO-7')).toEqual({ S1: 10, S2: 4 })
  })

  it('never dispatches past what the PO ordered, whatever the GRN says', async () => {
    const org = await makeOrg()
    await seedPo(org, 'PO-8')
    const r = await commitGrn(org, 'PO-8', 'G1', grn('h8', [{ clientSku: 'S1', receivedQty: 500 }]), false, ON)
    expect(r.autoDispatch).toMatchObject({ recorded: true, overOrder: ['S1'], lines: [{ clientSku: 'S1', units: 10 }] })
    expect(await unitsOn(org, 'PO-8')).toEqual({ S1: 10 })
  })
})
