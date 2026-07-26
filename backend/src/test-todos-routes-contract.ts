import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { connectDB } from './db'
import Todo from './models/Todo'
import User from './models/User'
import { anon, as, expectDenied } from './test/http'

// Mocks `sendResendEmail` for the whole file the same reliable way test-todo-notify.ts does — a
// vi.spyOn on the module namespace does NOT intercept todoNotify.ts's internal named-import call
// (confirmed in Task 5). vi.mock replaces the module binding itself, which every importer (routes/
// todos.ts → services/todoNotify.ts → services/email.ts) resolves against, so route-level assertions
// on the assignment-email side effect are reliable too.
const { sendResendEmailMock } = vi.hoisted(() => ({ sendResendEmailMock: vi.fn() }))
vi.mock('./services/email', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./services/email')>()
  return { ...actual, sendResendEmail: sendResendEmailMock }
})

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
  it('rejects assigning to a non-TODO_ROLES user on create', async () => {
    await User.create({ firebaseUid: 'mill-y', orgId: 'org-a', email: 'my@x', displayName: 'Miller Y', roles: ['miller'] })
    expectDenied(
      await as(pmA).post('/api/todos').send({ scope: 'shared', title: 'x', assignedTo: 'mill-y' }),
      [400],
    )
  })
  it('creates a shared todo with a valid TODO_ROLES assignee and persists assignedTo', async () => {
    await User.create({ firebaseUid: 'qm-y', orgId: 'org-a', email: 'qy@x', displayName: 'QM Y', roles: ['quality_manager'] })
    const res = await as(pmA).post('/api/todos').send({ scope: 'shared', title: 'valid assignee', assignedTo: 'qm-y' })
    expect(res.status).toBe(200)
    expect(res.body.assignedTo).toBe('qm-y')
    const doc = await Todo.findById(res.body._id).lean() as any
    expect(doc.assignedTo).toBe('qm-y')
  })
})

describe('GET /api/todos — views, isolation, search', () => {
  beforeEach(async () => {
    await Todo.deleteMany({})
    await User.deleteMany({})
    await Todo.create({ orgId: 'org-a', scope: 'personal', title: 'mine-personal', createdBy: 'pm-a' })
    await Todo.create({ orgId: 'org-a', scope: 'personal', title: 'ops-personal', createdBy: 'ops-a' })
    await Todo.create({ orgId: 'org-a', scope: 'shared', title: 'assigned-to-pm', createdBy: 'ops-a', assignedTo: 'pm-a' })
    await Todo.create({ orgId: 'org-a', scope: 'shared', title: 'unassigned', createdBy: 'ops-a' })
  })

  it('view=mine returns own personal + shared-assigned-to-me, not others\' personal', async () => {
    const res = await as(pmA).get('/api/todos?view=mine')
    const titles = res.body.map((t: any) => t.title)
    expect(titles).toContain('mine-personal')
    expect(titles).toContain('assigned-to-pm')
    expect(titles).not.toContain('ops-personal')
    expect(titles).not.toContain('unassigned')
  })
  it('view=all returns all shared in org but never personal items', async () => {
    const res = await as(pmA).get('/api/todos?view=all')
    const titles = res.body.map((t: any) => t.title)
    expect(titles).toContain('unassigned')
    expect(titles).toContain('assigned-to-pm')
    expect(titles).not.toContain('mine-personal')
  })
  it('does not leak another org\'s shared items', async () => {
    await Todo.create({ orgId: 'org-b', scope: 'shared', title: 'orgB-shared', createdBy: 'qm-b' })
    const res = await as(pmA).get('/api/todos?view=all')
    expect(res.body.map((t: any) => t.title)).not.toContain('orgB-shared')
  })
  it('q matches assignee display name', async () => {
    await User.create({ firebaseUid: 'vk-a', orgId: 'org-a', email: 'v@x', displayName: 'Vedika', roles: ['quality_manager'] })
    await Todo.create({ orgId: 'org-a', scope: 'shared', title: 'chase lab', createdBy: 'ops-a', assignedTo: 'vk-a' })
    const res = await as(pmA).get('/api/todos?view=all&q=vedika')
    expect(res.body.map((t: any) => t.title)).toContain('chase lab')
  })
})

describe('PATCH/DELETE /api/todos/:id — permissions & stamping', () => {
  it('personal item: non-owner cannot edit (404-style denial) and owner can', async () => {
    const t = await Todo.create({ orgId: 'org-a', scope: 'personal', title: 'p', createdBy: 'pm-a' })
    expectDenied(await as({ roles: ['ops_manager'], orgId: 'org-a', uid: 'ops-a', displayName: 'Ops' }).patch(`/api/todos/${t._id}`).send({ title: 'hacked' }), [403, 404])
    const ok = await as(pmA).patch(`/api/todos/${t._id}`).send({ title: 'edited' })
    expect(ok.status).toBe(200)
    expect((await Todo.findById(t._id).lean() as any).title).toBe('edited')
  })
  it('status→completed stamps completedAt/By; reopening clears them', async () => {
    const t = await Todo.create({ orgId: 'org-a', scope: 'shared', title: 's', createdBy: 'ops-a' })
    await as(pmA).patch(`/api/todos/${t._id}`).send({ status: 'completed' })
    let d = await Todo.findById(t._id).lean() as any
    expect(d.status).toBe('completed'); expect(d.completedBy).toBe('pm-a'); expect(d.completedAt).toBeTruthy()
    await as(pmA).patch(`/api/todos/${t._id}`).send({ status: 'in_progress' })
    d = await Todo.findById(t._id).lean() as any
    expect(d.completedAt == null).toBe(true); expect(d.completedBy == null).toBe(true)
  })
  it('rejects assigning to a non-TODO_ROLES user', async () => {
    await User.create({ firebaseUid: 'mill-x', orgId: 'org-a', email: 'm@x', displayName: 'Miller X', roles: ['miller'] })
    const t = await Todo.create({ orgId: 'org-a', scope: 'shared', title: 's2', createdBy: 'ops-a' })
    expectDenied(await as(pmA).patch(`/api/todos/${t._id}`).send({ assignedTo: 'mill-x' }), [400])
  })
  it('shared delete: non-creator non-manager blocked; manager allowed', async () => {
    const t = await Todo.create({ orgId: 'org-a', scope: 'shared', title: 's3', createdBy: 'ops-a' })
    const qmA = { roles: ['quality_manager'], orgId: 'org-a', uid: 'qm-a', displayName: 'QM' }
    expectDenied(await as(qmA).delete(`/api/todos/${t._id}`), [403, 404])
    expect((await as(pmA).delete(`/api/todos/${t._id}`)).status).toBe(200)  // plant_manager, not the assignee
  })
  it('shared delete: the ASSIGNEE cannot delete, even a manager — only the creator (or a non-assignee manager)', async () => {
    const t = await Todo.create({ orgId: 'org-a', scope: 'shared', title: 's4', createdBy: 'ops-a', assignedTo: 'pm-a' })
    expectDenied(await as(pmA).delete(`/api/todos/${t._id}`), [403])   // pm-a IS the assignee → blocked
    const opsA = { roles: ['ops_manager'], orgId: 'org-a', uid: 'ops-a', displayName: 'Ops' }
    expect((await as(opsA).delete(`/api/todos/${t._id}`)).status).toBe(200)  // the creator can
  })
})

describe('GET /api/users/directory', () => {
  beforeEach(async () => {
    await User.deleteMany({})
  })

  it('403 for a non-TODO_ROLES caller', async () => {
    expectDenied(await as(millerA).get('/api/users/directory'), [403])
  })
  it('returns only active TODO_ROLES users in the caller\'s org', async () => {
    await User.create({ firebaseUid: 'vk-a', orgId: 'org-a', email: 'v@x', displayName: 'Vedika', roles: ['quality_manager'] })
    await User.create({ firebaseUid: 'mill-x', orgId: 'org-a', email: 'm@x', displayName: 'Miller X', roles: ['miller'] })
    const res = await as(pmA).get('/api/users/directory')
    expect(res.status).toBe(200)
    const uids = res.body.map((u: any) => u.uid)
    expect(uids).toContain('vk-a')       // quality_manager → included
    expect(uids).not.toContain('mill-x') // miller → excluded
  })
})

describe('POST /api/todos/sweep — cron bypass', () => {
  // Save/restore the prior value in try/finally so a thrown assertion never leaves CRON_SECRET set
  // (which would otherwise leak into unrelated later tests/suites run in the same process).
  async function withCronSecret(value: string, run: () => Promise<void>) {
    const prev = process.env.CRON_SECRET
    process.env.CRON_SECRET = value
    try {
      await run()
    } finally {
      if (prev === undefined) delete process.env.CRON_SECRET
      else process.env.CRON_SECRET = prev
    }
  }

  it('runs for a cron-secret caller without a token', async () => {
    await withCronSecret('test-secret', async () => {
      const res = await anon().post('/api/todos/sweep').set('x-cron-secret', 'test-secret')
      expect(res.status).toBe(200)
      expect(Array.isArray(res.body.results)).toBe(true)
    })
  })
  it('still 401s an anonymous caller with no/wrong secret', async () => {
    await withCronSecret('test-secret', async () => {
      expectDenied(await anon().post('/api/todos/sweep'), [401])
      expectDenied(await anon().post('/api/todos/sweep').set('x-cron-secret', 'wrong'), [401])
    })
  })
  it('runs for an authed manager (own org) and 403s a non-manager TODO role', async () => {
    const res = await as(pmA).post('/api/todos/sweep')
    expect(res.status).toBe(200)
    expect(res.body.orgId).toBe(ORG_A)
    const qmA = { roles: ['quality_manager'], orgId: ORG_A, uid: 'qm-a', displayName: 'QM' }
    expectDenied(await as(qmA).post('/api/todos/sweep'), [403])
  })
})

describe('POST/PATCH /api/todos — assignment email wiring', () => {
  beforeEach(() => {
    sendResendEmailMock.mockReset().mockResolvedValue(true)
  })

  it('POST with scope shared + a valid assignedTo fires the assignment email once', async () => {
    await User.create({ firebaseUid: 'vk-post', orgId: ORG_A, email: 'vk@x.com', notifyEmail: 'vk@real.com', displayName: 'Vedika', roles: ['quality_manager'] })
    const res = await as(pmA).post('/api/todos').send({ scope: 'shared', title: 'chase lab result', assignedTo: 'vk-post' })
    expect(res.status).toBe(200)
    // notifyAssignment is fire-and-forget (route doesn't await it) — poll rather than assert
    // immediately, since the mocked send may still be in flight when the HTTP response returns.
    await vi.waitFor(() => expect(sendResendEmailMock).toHaveBeenCalledTimes(1))
    expect(sendResendEmailMock.mock.calls[0][0]).toContain('vk@real.com')
  })

  it('a title-only PATCH does not fire the assignment email', async () => {
    const t = await Todo.create({ orgId: ORG_A, scope: 'shared', title: 'existing', createdBy: 'ops-a', assignedTo: 'vk-post' })
    const res = await as(pmA).patch(`/api/todos/${t._id}`).send({ title: 'renamed' })
    expect(res.status).toBe(200)
    // No async race here: the route only calls notifyAssignment inside `if (doc.assignedTo &&
    // doc.assignedTo !== prevAssignee)`, and a title-only body never touches assignedTo at all, so
    // that branch is never entered (nothing fire-and-forget to wait for).
    expect(sendResendEmailMock).not.toHaveBeenCalled()
  })
})
