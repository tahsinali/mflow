import PoCloseout from './models/PoCloseout'
import { beforeAll, describe, expect, it } from 'vitest'
import { connectDB } from './db'
import { as, makeOrg } from './test/http'
import PoDraft from './models/PoDraft'

// Moving a Sales Order's expiry date is a dispatch-desk act: a supervisor who can record a shipment can
// also record that the customer moved the deadline. It is deliberately a separate route from
// PATCH /po/:id, which reschedules production and can rename the order — those stay with managers.
const ROLE = (org: string, role: string) => ({ roles: [role], orgId: org })
const DAY = 864e5

type PoStatus = 'review' | 'buffering' | 'created' | 'completed'
const mkPo = async (org: string, status: PoStatus = 'created', expiry: Date | null = new Date('2026-08-01')) => (await PoDraft.create({
  orgId: org, poNumber: 'PO-E1', clientGstin: 'G1', clientName: 'Acme', createdBy: 'seed', status,
  ...(expiry ? { poExpiryDate: expiry } : {}),
  lines: [{ clientSku: 'S1', qty: 10, unitPrice: 10 }],
})) as any

const extend = (org: string, role: string, id: string, poExpiryDate: unknown) =>
  as(ROLE(org, role)).post(`/api/po/${id}/extend`).send({ poExpiryDate })

describe('POST /api/po/:id/extend', () => {
  beforeAll(async () => { await connectDB() })

  it('lets a supervisor move the expiry date', async () => {
    const org = await makeOrg()
    const po = await mkPo(org)
    const to = new Date(Date.now() + 30 * DAY)
    const res = await extend(org, 'supervisor', String(po._id), to.toISOString())
    expect(res.status).toBe(200)
    expect(new Date((await PoDraft.findById(po._id))!.get('poExpiryDate') as Date).toDateString()).toBe(to.toDateString())
  })

  it('moves the ship date by as many days as the expiry moved, unless it was moved by hand', async () => {
    const org = await makeOrg()
    const target = new Date(Date.now() + 5 * DAY), expiry = new Date(Date.now() + 6 * DAY)
    const po = await mkPo(org)
    await PoDraft.updateOne({ _id: po._id }, { $set: { dispatchTargetDate: target, poExpiryDate: expiry } })
    expect((await extend(org, 'supervisor', String(po._id), new Date(expiry.getTime() + 10 * DAY).toISOString())).status).toBe(200)
    const after = await PoDraft.findById(po._id)
    expect((after!.get('dispatchTargetDate') as Date).getTime()).toBe(target.getTime() + 10 * DAY)

    // A shorter expiry leaves the ship date alone.
    await extend(org, 'supervisor', String(po._id), new Date(Date.now() + 2 * DAY).toISOString())
    expect(((await PoDraft.findById(po._id))!.get('dispatchTargetDate') as Date).getTime()).toBe(target.getTime() + 10 * DAY)

    // A date moved by hand stays.
    const moved = await mkPo(org)
    await PoDraft.updateOne({ _id: moved._id }, { $set: { dispatchTargetDate: target, poExpiryDate: expiry, targetMoved: { from: target, at: new Date(), by: 'u' } } })
    await extend(org, 'supervisor', String(moved._id), new Date(expiry.getTime() + 10 * DAY).toISOString())
    expect(((await PoDraft.findById(moved._id))!.get('dispatchTargetDate') as Date).getTime()).toBe(target.getTime())
  })

  it('records who extended it on the order, and leaves a closed PO in the batch alone', async () => {
    const org = await makeOrg()
    const po = await mkPo(org)
    const target = new Date(Date.now() + 5 * DAY), open = new Date(Date.now() + 6 * DAY), shut = new Date(Date.now() + 1 * DAY)
    await PoDraft.updateOne({ _id: po._id }, { $set: { dispatchTargetDate: target, sourcePos: [
      { poNumber: 'OPEN-1', clientGstin: 'G', parsedExpiryDate: open, lines: [] }, { poNumber: 'SHUT-1', clientGstin: 'G', parsedExpiryDate: shut, lines: [] },
    ] } })
    await PoCloseout.create({ orgId: org, poNumber: 'SHUT-1', clientGstin: 'G', closedBy: 'u', closedAt: new Date(), draftId: po._id, closeReason: 'expired' } as any)
    expect((await extend(org, 'supervisor', String(po._id), new Date(open.getTime() + 3 * DAY).toISOString())).status).toBe(200)
    const after = await PoDraft.findById(po._id).lean() as any
    expect(new Date(after.dispatchTargetDate).getTime()).toBe(target.getTime() + 3 * DAY)   // measured from the open PO, not the closed one
    expect(new Date(after.sourcePos.find((m: any) => m.poNumber === 'SHUT-1').parsedExpiryDate).getTime()).toBe(shut.getTime())
    expect(after.revisions.at(-1).summary).toMatch(/ship date/)
  })

  it('a date set by hand on the Sales Order is not moved by a later extension', async () => {
    const org = await makeOrg()
    const po = await mkPo(org)
    const expiry = new Date(Date.now() + 6 * DAY), set = new Date(Date.now() + 4 * DAY)
    await PoDraft.updateOne({ _id: po._id }, { $set: { dispatchTargetDate: new Date(Date.now() + 5 * DAY), poExpiryDate: expiry } })
    const key = set.toISOString().slice(0, 10)
    expect((await as(ROLE(org, 'plant_manager')).patch(`/api/po/${po._id}`).send({ dispatchTargetDate: key })).status).toBe(200)
    await extend(org, 'supervisor', String(po._id), new Date(expiry.getTime() + 10 * DAY).toISOString())
    const after = await PoDraft.findById(po._id).lean() as any
    expect(new Date(after.dispatchTargetDate).toISOString().slice(0, 10)).toBe(key)
    expect(after.targetMoved).toBeTruthy()
  })

  it('lets managers do it too', async () => {
    const org = await makeOrg()
    for (const role of ['plant_manager', 'ops_manager']) {
      const po = await mkPo(org)
      expect((await extend(org, role, String(po._id), new Date(Date.now() + 10 * DAY).toISOString())).status).toBe(200)
    }
  })

  it('refuses a role that cannot work the dispatch desk', async () => {
    const org = await makeOrg()
    const po = await mkPo(org)
    expect((await extend(org, 'packer', String(po._id), new Date().toISOString())).status).toBe(403)
  })

  it('accepts an EARLIER date — the original is usually an unconfirmed parse, so correcting it back is valid', async () => {
    const org = await makeOrg()
    const po = await mkPo(org, 'created', new Date('2026-12-01'))
    const earlier = new Date('2026-09-01')
    expect((await extend(org, 'supervisor', String(po._id), earlier.toISOString())).status).toBe(200)
    expect(new Date((await PoDraft.findById(po._id))!.get('poExpiryDate') as Date).toDateString()).toBe(earlier.toDateString())
  })

  it('sets a date on an order that never had one', async () => {
    const org = await makeOrg()
    const po = await mkPo(org, 'created', null)
    expect((await extend(org, 'supervisor', String(po._id), new Date('2026-11-01').toISOString())).status).toBe(200)
    expect((await PoDraft.findById(po._id))!.get('poExpiryDate')).toBeTruthy()
  })

  it('rejects a junk date without touching the order', async () => {
    const org = await makeOrg()
    const po = await mkPo(org)
    const res = await extend(org, 'supervisor', String(po._id), 'not-a-date')
    expect(res.status).toBe(400)
    expect(res.body.error).toBe('invalid_expiry_date')
    expect(new Date((await PoDraft.findById(po._id))!.get('poExpiryDate') as Date).toDateString())
      .toBe(new Date('2026-08-01').toDateString())   // unchanged
  })

  it('404s a completed order — a closed-out PO is reopened, not extended', async () => {
    const org = await makeOrg()
    const po = await mkPo(org, 'completed')
    expect((await extend(org, 'supervisor', String(po._id), new Date().toISOString())).status).toBe(404)
  })

  it('does not reach into another org', async () => {
    const a = await makeOrg(); const b = await makeOrg()
    const po = await mkPo(a)
    expect((await extend(b, 'plant_manager', String(po._id), new Date().toISOString())).status).toBe(404)
  })
})
