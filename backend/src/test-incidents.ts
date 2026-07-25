import { beforeAll, describe, expect, it } from 'vitest'
import { connectDB } from './db'
import Incident from './models/Incident'
import Expense from './models/Expense'
import AccountEntry from './models/AccountEntry'
import { as, anon, expectDenied, makeOrg } from './test/http'

// L2 contract for the incident engine (unplanned work). Encodes the lifecycle authority: anyone
// reports, managers triage, the assigned doer records an action, a ladder-routed verifier reviews
// (approve / rework / reject), and any cost spawns an Expense + AP entry. ₹ is plant_manager-only.

let ORG_A = '', ORG_B = ''
let pmA: any, supA: any, packerA: any, pmB: any

beforeAll(async () => {
  await connectDB()
  ORG_A = await makeOrg()
  ORG_B = await makeOrg()
  pmA = { roles: ['plant_manager'], orgId: ORG_A, uid: 'pm-a', displayName: 'PM A' }
  supA = { roles: ['supervisor'], orgId: ORG_A, uid: 'sup-a', displayName: 'Sup A' }
  packerA = { roles: ['packer'], orgId: ORG_A, uid: 'packer-a', displayName: 'Packer A' }
  pmB = { roles: ['plant_manager'], orgId: ORG_B, uid: 'pm-b' }
})

describe('incident report + access', () => {
  it('rejects unauthenticated', async () => {
    expect((await anon().post('/api/incidents').send({ type: 'maintenance', urgency: 'attention' })).status).toBe(401)
  })
  it('any role can report; it lands as reported', async () => {
    const res = await as(packerA).post('/api/incidents').send({
      type: 'maintenance', urgency: 'attention', location: 'Packing hall', notes: 'Belt fraying',
    })
    expect(res.status).toBe(201)
    const inc = await Incident.findById(res.body.id).lean() as any
    expect(inc.status).toBe('reported')
    expect(inc.reportedBy).toBe('packer-a')
  })
  it('a floor worker cannot see the manager register or triage', async () => {
    expectDenied(await as(packerA).get('/api/incidents'), [403])
  })
})

// afterEach wipes collections, so each test drives the whole flow it needs from scratch.
describe('triage -> do -> review', () => {
  const report = () => as(packerA).post('/api/incidents')
    .send({ type: 'maintenance', urgency: 'attention', location: 'Mill 2', notes: 'Bearing noise' })
  const assign = (id: string) => as(supA).post(`/api/incidents/${id}/triage`)
    .send({ decision: 'assign', assignedUids: ['packer-a'], assignedNames: ['Packer A'] })

  it('a packer cannot triage; a supervisor assigns, the doer acts, a supervisor approves', async () => {
    const id = (await report()).body.id
    // A packer cannot triage.
    expectDenied(await as(packerA).post(`/api/incidents/${id}/triage`).send({ decision: 'assign', assignedUids: ['packer-a'] }), [403])
    expect((await assign(id)).status).toBe(200)
    expect((await Incident.findById(id).lean() as any).status).toBe('assigned')

    // The assigned doer records an action → routed to a supervisor to review.
    const a = await as(packerA).post(`/api/incidents/${id}/action`).send({ notes: 'Greased and tightened' })
    expect(a.status).toBe(200)
    const acted = await Incident.findById(id).lean() as any
    expect(acted.status).toBe('awaiting_review')
    expect(acted.reviewRole).toBe('supervisor')
    expect(acted.actions.length).toBe(1)

    // The doer cannot review their own work; a supervisor approves.
    expectDenied(await as(packerA).post(`/api/incidents/${id}/review`).send({ decision: 'approve' }), [403])
    const r = await as(supA).post(`/api/incidents/${id}/review`).send({ decision: 'approve' })
    expect(r.status).toBe(200)
    expect((await Incident.findById(id).lean() as any).status).toBe('approved')
  })

  it('rework requires a reason and sends it back to the doer', async () => {
    const id = (await report()).body.id
    await assign(id)
    await as(packerA).post(`/api/incidents/${id}/action`).send({ notes: 'Wiped' })
    expectDenied(await as(supA).post(`/api/incidents/${id}/review`).send({ decision: 'rework' }), [400]) // no reason
    const r = await as(supA).post(`/api/incidents/${id}/review`).send({ decision: 'rework', reason: 'Still not right' })
    expect(r.status).toBe(200)
    expect((await Incident.findById(id).lean() as any).status).toBe('rework')
  })
})

describe('dismiss', () => {
  it('a dismissed report records the reason for the reporter', async () => {
    const rep = await as(packerA).post('/api/incidents').send({ type: 'pest', urgency: 'note', location: 'Store', notes: 'Maybe a droppings' })
    const iid = rep.body.id
    expectDenied(await as(supA).post(`/api/incidents/${iid}/triage`).send({ decision: 'dismiss' }), [400]) // no reason
    const d = await as(supA).post(`/api/incidents/${iid}/triage`).send({ decision: 'dismiss', reason: 'Checked — nothing there' })
    expect(d.status).toBe(200)
    const inc = await Incident.findById(iid).lean() as any
    expect(inc.status).toBe('dismissed')
    expect(inc.dismissReason).toBe('Checked — nothing there')
  })
})

describe('reactive repair -> expense', () => {
  const logRepair = () => as(supA).post('/api/incidents').send({
    type: 'maintenance', urgency: 'note', location: 'Mill 1', notes: 'Replaced belt',
    resolved: true, action: { notes: 'Replaced belt', cost: 3200, paymentTiming: 'due', externalPerformer: 'Local tech' },
  })

  it('a supervisor logs an already-resolved repair with a cost → approved + Expense + AP entry, ₹-gated', async () => {
    const res = await logRepair()
    expect(res.status).toBe(201)
    const iid = res.body.id
    const inc = await Incident.findById(iid).lean() as any
    expect(inc.status).toBe('approved')
    expect(inc.expenseId).toBeTruthy()
    const exp = await Expense.findById(inc.expenseId).lean() as any
    expect(exp.total).toBe(3200)
    expect(exp.lines[0].categoryKey).toBe('maintenance')
    const entry = await AccountEntry.findOne({ orgId: ORG_A, 'source.kind': 'expense', 'source.id': inc.expenseId }).lean() as any
    expect(entry).toBeTruthy()
    expect(entry.amount).toBe(3200)

    // ₹ is stripped for a non-plant_manager reader, shown to a plant_manager.
    const rowSup = (await as(supA).get('/api/incidents?status=all')).body.incidents.find((r: any) => String(r._id) === iid)
    expect(rowSup.actions[0].cost).toBeUndefined()
    const rowPm = (await as(pmA).get('/api/incidents?status=all')).body.incidents.find((r: any) => String(r._id) === iid)
    expect(rowPm.actions[0].cost).toBe(3200)
  })

  it('a floor worker cannot log a reactive repair', async () => {
    expectDenied(await as(packerA).post('/api/incidents').send({
      type: 'maintenance', urgency: 'note', notes: 'x', resolved: true, action: { notes: 'x', cost: 100 },
    }), [403])
  })
})

describe('tenant isolation', () => {
  it('org B never sees org A incidents', async () => {
    const list = await as(pmB).get('/api/incidents?status=all')
    expect(list.status).toBe(200)
    expect(list.body.incidents.length).toBe(0)
  })
})
