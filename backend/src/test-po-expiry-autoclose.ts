import { beforeAll, describe, expect, it } from 'vitest'
import { connectDB } from './db'
import { makeOrg } from './test/http'
import PoDraft from './models/PoDraft'
import PoCloseout from './models/PoCloseout'
import Challan from './models/Challan'
import { sweepExpiredPos, startOfTodayIST } from './services/poExpiry'

// A PO closes on its own expiry date. Before that it is live; after it, it is not an order any more.
// A PO with no expiry date never auto-closes — nothing says when it lapsed, so a person decides.
const past = () => new Date(startOfTodayIST().getTime() - 3 * 864e5)
const future = () => new Date(startOfTodayIST().getTime() + 3 * 864e5)

const mkPo = (org: string, poNumber: string, expiry: Date | null, qty = 100) => PoDraft.create({
  orgId: org, poNumber, clientGstin: 'G1', clientName: 'Acme', createdBy: 'seed', status: 'created',
  ...(expiry ? { poExpiryDate: expiry } : {}),
  lines: [{ clientSku: 'S1', qty, unitPrice: 10, gstRate: 5 }],
})

describe('sweepExpiredPos', () => {
  beforeAll(async () => { await connectDB() })

  it('closes a PO past its expiry date and snapshots what it was owed', async () => {
    const org = await makeOrg()
    const po = await mkPo(org, 'PO-X1', past())
    // 40 of 100 shipped before it lapsed.
    await Challan.create({ orgId: org, clientGstin: 'G1', clientName: 'Acme', poNumbers: ['PO-X1'],
      status: 'dispatched', dispatchedAt: new Date(), createdBy: 'seed',
      lines: [{ clientSku: 'S1', dispatchedUnits: 40, unitSellPrice: 10 }] })

    const { expiredPoIds } = await sweepExpiredPos(org)
    expect(expiredPoIds).toEqual([String(po._id)])
    expect((await PoDraft.findById(po._id))!.get('status')).toBe('expired')

    const snap = await PoCloseout.findOne({ orgId: org, poNumber: 'PO-X1' }).lean() as any
    expect(snap.closeReason).toBe('expired')
    expect(snap.orderedUnits).toBe(100)
    expect(snap.dispatchedUnits).toBe(40)   // the gap is recorded, not papered over
  })

  it('leaves a PO with NO expiry date open for someone to close by hand', async () => {
    const org = await makeOrg()
    const po = await mkPo(org, 'PO-X2', null)
    expect((await sweepExpiredPos(org)).expiredPoIds).toEqual([])
    expect((await PoDraft.findById(po._id))!.get('status')).toBe('created')
    expect(await PoCloseout.countDocuments({ orgId: org, poNumber: 'PO-X2' })).toBe(0)
  })

  it('leaves a PO whose expiry date is still ahead alone', async () => {
    const org = await makeOrg()
    const po = await mkPo(org, 'PO-X3', future())
    expect((await sweepExpiredPos(org)).expiredPoIds).toEqual([])
    expect((await PoDraft.findById(po._id))!.get('status')).toBe('created')
  })

  it('is idempotent — a second sweep finds nothing left to close', async () => {
    const org = await makeOrg()
    await mkPo(org, 'PO-X4', past())
    expect((await sweepExpiredPos(org)).expiredPoIds).toHaveLength(1)
    expect((await sweepExpiredPos(org)).expiredPoIds).toEqual([])
  })

  it('is scoped to one org when given one', async () => {
    const a = await makeOrg(); const b = await makeOrg()
    await mkPo(a, 'PO-X5', past())
    const bPo = await mkPo(b, 'PO-X6', past())
    expect((await sweepExpiredPos(a)).expiredPoIds).toHaveLength(1)
    expect((await PoDraft.findById(bPo._id))!.get('status')).toBe('created')   // other org untouched
  })

  it('does not touch a PO that is already completed or discarded', async () => {
    const org = await makeOrg()
    const done = await PoDraft.create({ orgId: org, poNumber: 'PO-X7', clientGstin: 'G1', clientName: 'Acme',
      createdBy: 'seed', status: 'completed', poExpiryDate: past(), lines: [{ clientSku: 'S1', qty: 10, unitPrice: 10 }] })
    expect((await sweepExpiredPos(org)).expiredPoIds).toEqual([])
    expect((await PoDraft.findById(done._id))!.get('status')).toBe('completed')
  })
})
