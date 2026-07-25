import { beforeEach, describe, expect, it } from 'vitest'
import { connectDB } from './db'
import LabTestOrder from './models/LabTestOrder'
import Expense from './models/Expense'
import { as, anon, expectDenied, makeOrg } from './test/http'

// L2 contract for lab-test orders: raise (gated), per-item approve/rework/reject by a plant_manager,
// resolution → one draft Expense for the approved total (owned by the requestor), rework round-trip,
// cadence policy, and tenant isolation.

let orgId = '', orgB = ''
const qm = () => as({ uid: 'qm', roles: ['quality_manager'], orgId, displayName: 'QM' })
const pm = () => as({ uid: 'pm', roles: ['plant_manager'], orgId, displayName: 'Boss' })
const packer = () => as({ uid: 'pk', roles: ['packer'], orgId })
const pmB = () => as({ uid: 'pmb', roles: ['plant_manager'], orgId: orgB })

beforeEach(async () => { await connectDB(); orgId = await makeOrg(); orgB = await makeOrg() })

const raise = (items: unknown[]) => qm().post('/api/lab-orders').send({ items })
const itemsOf = async (id: string) => ((await LabTestOrder.findById(id).lean()) as any).items

describe('raise + access', () => {
  it('rejects anon and non-raiser roles', async () => {
    expect((await anon().post('/api/lab-orders').send({ items: [{ description: 'x', cost: 1 }] })).status).toBe(401)
    expectDenied(await packer().post('/api/lab-orders').send({ items: [{ description: 'x', cost: 1 }] }), [403])
  })
  it('a quality_manager raises an itemized order', async () => {
    const r = await raise([{ description: 'Nutrition panel', products: ['ragi'], cost: 5000 }])
    expect(r.status).toBe(201)
    const o = await LabTestOrder.findById(r.body.id).lean() as any
    expect(o.status).toBe('open')
    expect(o.items[0].status).toBe('pending')
  })
})

describe('per-item review → resolution → expense draft', () => {
  it('approving every item approves the order and spawns ONE draft expense for the requestor', async () => {
    const id = (await raise([{ description: 'Nutrition', products: ['ragi'], cost: 5000 }, { description: 'Heavy metals', cost: 3000 }])).body.id
    const [i0, i1] = await itemsOf(id)
    // Only a plant_manager may review.
    expectDenied(await qm().post(`/api/lab-orders/${id}/items/${i0._id}/review`).send({ decision: 'approve' }), [403])

    expect((await pm().post(`/api/lab-orders/${id}/items/${i0._id}/review`).send({ decision: 'approve' })).status).toBe(200)
    expect((await LabTestOrder.findById(id).lean() as any).status).toBe('open')   // one still pending

    expect((await pm().post(`/api/lab-orders/${id}/items/${i1._id}/review`).send({ decision: 'approve' })).status).toBe(200)
    const done = await LabTestOrder.findById(id).lean() as any
    expect(done.status).toBe('approved')
    expect(done.approvedTotal).toBe(8000)
    expect(done.expenseId).toBeTruthy()

    const exp = await Expense.findById(done.expenseId).lean() as any
    expect(exp.status).toBe('draft')                 // the requestor files it
    expect(exp.loggedBy).toBe('qm')                  // owned by the requestor, not the approver
    expect(String(exp.labOrderId)).toBe(String(id))
    expect(exp.total).toBe(8000)
    expect(exp.lines[0].categoryKey).toBe('lab_tests')
  })

  it('rework requires a reason, sends the item back, and the requestor fixes it → pending', async () => {
    const id = (await raise([{ description: 'X', cost: 1000 }])).body.id
    const [i0] = await itemsOf(id)
    expectDenied(await pm().post(`/api/lab-orders/${id}/items/${i0._id}/review`).send({ decision: 'rework' }), [400]) // no reason
    expect((await pm().post(`/api/lab-orders/${id}/items/${i0._id}/review`).send({ decision: 'rework', reason: 'Get a second quote' })).status).toBe(200)
    expect((await itemsOf(id))[0].status).toBe('rework')

    const fix = await qm().patch(`/api/lab-orders/${id}/items/${i0._id}`).send({ description: 'X', cost: 800 })
    expect(fix.status).toBe(200)
    const after = await itemsOf(id)
    expect(after[0].status).toBe('pending')
    expect(after[0].cost).toBe(800)
    expect((await LabTestOrder.findById(id).lean() as any).status).toBe('open')
  })

  it('all items rejected → order rejected, no expense', async () => {
    const id = (await raise([{ description: 'X', cost: 1000 }])).body.id
    const [i0] = await itemsOf(id)
    await pm().post(`/api/lab-orders/${id}/items/${i0._id}/review`).send({ decision: 'reject', reason: 'not needed' })
    const done = await LabTestOrder.findById(id).lean() as any
    expect(done.status).toBe('rejected')
    expect(done.expenseId).toBeFalsy()
    expect(await Expense.countDocuments({ orgId, labOrderId: id })).toBe(0)
  })
})

describe('cadence policy', () => {
  it('sets a per-product cadence and reflects it in coverage; rejects invalid values', async () => {
    expect((await pm().put('/api/lab-tests/cadence').send({ productKey: 'ragi', cadenceMonths: 6 })).status).toBe(200)
    expectDenied(await pm().put('/api/lab-tests/cadence').send({ productKey: 'ragi', cadenceMonths: 4 }), [400])
    const cov = await pm().get('/api/lab-tests/coverage')
    expect(cov.status).toBe(200)
    expect(cov.body.policies.find((p: any) => p.productKey === 'ragi').cadenceMonths).toBe(6)
    // 'never' is allowed (null).
    expect((await pm().put('/api/lab-tests/cadence').send({ productKey: 'wheat', cadenceMonths: null })).status).toBe(200)
  })
})

describe('tenant isolation', () => {
  it('org B never sees org A lab orders', async () => {
    await raise([{ description: 'X', cost: 1 }])
    const other = await pmB().get('/api/lab-orders')
    expect(other.status).toBe(200)
    expect(other.body.orders.length).toBe(0)
  })
})
