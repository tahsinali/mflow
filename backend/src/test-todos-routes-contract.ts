import { beforeAll, describe, expect, it } from 'vitest'
import { connectDB } from './db'
import Todo from './models/Todo'
import { anon, as, expectDenied } from './test/http'

const ORG_A = 'org-a'
const pmA = { roles: ['plant_manager'], orgId: ORG_A, uid: 'pm-a', displayName: 'PM' }
const millerA = { roles: ['miller'], orgId: ORG_A, uid: 'mill-a', displayName: 'Mill' }

beforeAll(async () => { await connectDB() })

describe('POST /api/todos — gate + allowlist', () => {
  it('401 for anonymous', async () => {
    expect((await anon().post('/api/todos').send({ scope: 'personal', title: 'x' })).status).toBe(401)
  })
  it('403 for a non-TODO_ROLES user (miller)', async () => {
    expectDenied(await as(millerA).post('/api/todos').send({ scope: 'personal', title: 'x' }), [403])
  })
  it('creates a personal todo, deriving orgId/createdBy from the token', async () => {
    const res = await as(pmA).post('/api/todos').send({
      scope: 'personal', title: 'reconcile bank stmt',
      orgId: 'org-b', createdBy: 'attacker', status: 'completed', completedBy: 'x',  // all must be ignored
    })
    expect(res.status).toBe(200)
    const doc = await Todo.findById(res.body._id).lean() as any
    expect(doc.orgId).toBe(ORG_A)
    expect(doc.createdBy).toBe('pm-a')
    expect(doc.status).toBe('not_started')   // status not mass-assigned on create
    expect(doc.completedBy).toBeUndefined()
  })
})
