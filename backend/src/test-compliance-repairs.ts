import { beforeAll, describe, expect, it } from 'vitest'
import { connectDB } from './db'
import AccountEntry from './models/AccountEntry'
import ComplianceLog from './models/ComplianceLog'
import { as, anon, expectDenied, makeOrg } from './test/http'

// L2 contract for the Repair surface: supervisors + managers only, a repair with a cost posts an
// open payable to the AP ledger, a zero-cost repair does not, and the ₹ cost is returned here (unlike
// the rest of compliance, where it is plant-manager-only).

let ORG_A = '', ORG_B = ''
let pmA: any, supA: any, packerA: any, pmB: any

beforeAll(async () => {
  await connectDB()
  ORG_A = await makeOrg()
  ORG_B = await makeOrg()
  pmA = { roles: ['plant_manager'], orgId: ORG_A, uid: 'pm-a', displayName: 'PM A' }
  supA = { roles: ['supervisor'], orgId: ORG_A, uid: 'sup-a', displayName: 'Sup A' }
  packerA = { roles: ['packer'], orgId: ORG_A, uid: 'packer-a' }
  pmB = { roles: ['plant_manager'], orgId: ORG_B, uid: 'pm-b' }
})

describe('repair access', () => {
  it('rejects unauthenticated', async () => {
    expect((await anon().get('/api/compliance/repairs')).status).toBe(401)
  })
  it('a floor worker cannot list or log repairs', async () => {
    expectDenied(await as(packerA).get('/api/compliance/repairs'), [403])
    expectDenied(await as(packerA).post('/api/compliance/repairs').send({ target: 'x', details: { cost: 100 } }), [403])
  })
  it('a supervisor can list and log', async () => {
    expect((await as(supA).get('/api/compliance/repairs')).status).toBe(200)
  })
})

describe('repair -> payable', () => {
  it('a repair with a cost creates an open payable and shows the cost back', async () => {
    const res = await as(supA).post('/api/compliance/repairs').send({
      target: 'Roller mill #2 bearing', externalPerformer: 'Local tech',
      details: { cost: 4500, partsReplaced: 'bearing', downtimeMinutes: 90 },
    })
    expect(res.status).toBe(201)
    const id = res.body.id

    const log = await ComplianceLog.findById(id).lean() as any
    expect(log.type).toBe('maintenance')
    expect(log.details.kind).toBe('repair')
    expect(log.details.cost).toBe(4500)

    const entry = await AccountEntry.findOne({ orgId: ORG_A, 'source.kind': 'repair', 'source.id': id }).lean() as any
    expect(entry).toBeTruthy()
    expect(entry.type).toBe('payable')
    expect(entry.status).toBe('open')
    expect(entry.amount).toBe(4500)

    const list = await as(supA).get('/api/compliance/repairs')
    const row = list.body.repairs.find((r: any) => String(r._id) === String(id))
    expect(row.cost).toBe(4500)                  // cost visible to supervisor here
    expect(row.payable.status).toBe('open')
  })

  it('a zero-cost repair posts no payable', async () => {
    const res = await as(supA).post('/api/compliance/repairs').send({ target: 'In-house tighten', details: { cost: 0 } })
    expect(res.status).toBe(201)
    const entry = await AccountEntry.findOne({ orgId: ORG_A, 'source.kind': 'repair', 'source.id': res.body.id }).lean()
    expect(entry).toBeNull()
  })

  it('is tenant-isolated — org B never sees org A repairs', async () => {
    const list = await as(pmB).get('/api/compliance/repairs')
    expect(list.status).toBe(200)
    expect(list.body.repairs.length).toBe(0)
  })
})
