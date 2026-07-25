import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { connectDB } from './db'
import Todo from './models/Todo'
import User from './models/User'
import Organization from './models/Organization'

// `todoNotify.ts` calls `sendResendEmail` via a direct named import, not through the module
// namespace object — with vitest/esbuild's ESM transform, `vi.spyOn(email, 'sendResendEmail')`
// does NOT intercept that internal call (confirmed: spy saw 0 calls). `vi.mock` replaces the
// module binding itself, which the internal import resolves against, so it reliably intercepts.
const { sendResendEmailMock } = vi.hoisted(() => ({ sendResendEmailMock: vi.fn() }))
vi.mock('./services/email', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./services/email')>()
  return { ...actual, sendResendEmail: sendResendEmailMock }
})

// vi.mock calls are hoisted above imports by vitest's transform, so this static import resolves
// against the mocked './services/email' binding — no dynamic import / top-level await needed.
import { todoDigestSweep, notifyAssignment } from './services/todoNotify'

beforeAll(async () => {
  await connectDB()
})

// The global afterEach in test/setup.ts wipes every collection between tests (L2-suite convention),
// so org/user fixtures must be re-seeded per test in beforeEach rather than once in beforeAll —
// a beforeAll-only seed here left the second test running against no User doc at all.
beforeEach(async () => {
  await Organization.create({ slug: 'org-n', name: 'N Org' })
  // Emails must satisfy services/email.ts's EMAIL_RE (requires a TLD dot in the domain) — dedupeEmails
  // silently drops anything that doesn't, so 'vk@x' / 'vk@real' (as in the original brief snippet)
  // would produce zero recipients and make this test fail for the wrong reason.
  await User.create({ firebaseUid: 'vk', orgId: 'org-n', email: 'vk@x.com', notifyEmail: 'vk@real.com', displayName: 'Vedika', roles: ['quality_manager'] })
})

describe('todoNotify', () => {
  it('notifyAssignment emails the assignee but not on self-assignment', async () => {
    sendResendEmailMock.mockReset().mockResolvedValue(true)
    await notifyAssignment('org-n', { title: 'chase lab', assignedTo: 'vk' }, 'ops-x')
    expect(sendResendEmailMock).toHaveBeenCalledTimes(1)
    expect(sendResendEmailMock.mock.calls[0][0]).toContain('vk@real.com')  // notifyEmail preferred
    sendResendEmailMock.mockClear()
    await notifyAssignment('org-n', { title: 'self', assignedTo: 'vk' }, 'vk')  // self → no email
    expect(sendResendEmailMock).not.toHaveBeenCalled()
  })

  it('digest includes assignee’s overdue assigned + personal items; sends nothing when clear', async () => {
    sendResendEmailMock.mockReset().mockResolvedValue(true)
    const yesterday = new Date(Date.now() - 864e5)
    await Todo.create({ orgId: 'org-n', scope: 'shared', title: 'overdue-assigned', createdBy: 'ops-x', assignedTo: 'vk', dueDate: yesterday })
    await Todo.create({ orgId: 'org-n', scope: 'personal', title: 'overdue-personal', createdBy: 'vk', dueDate: yesterday })
    const r = await todoDigestSweep('org-n')
    expect(r.sent).toBe(1)
    const html = sendResendEmailMock.mock.calls[0][2] as string
    expect(html).toContain('overdue-assigned')
    expect(html).toContain('overdue-personal')
    sendResendEmailMock.mockClear()
    // Complete both → next sweep sends nothing.
    await Todo.updateMany({ orgId: 'org-n' }, { status: 'completed', completedAt: new Date(), completedBy: 'vk' })
    const r2 = await todoDigestSweep('org-n')
    expect(r2.sent).toBe(0)
  })

  it('classifies a due-today item using IST boundaries, not naive server-local (UTC) ones', async () => {
    // Cloud Run has no TZ override, so the server clock is UTC. NOW = 2026-07-16T06:00:00Z is
    // 11:30 IST on 16 Jul. dueDate = 2026-07-15T20:30:00Z is 02:00 IST on 16 Jul — i.e. earlier
    // TODAY in IST. Under the OLD naive `Date.setHours(0,0,0,0)` math (server-local == UTC on
    // Cloud Run), start-of-today would land at 2026-07-16T00:00:00Z, and this dueDate — being
    // before that — would be wrongly bucketed as Overdue. Under the fixed IST math,
    // istStartOfToday(NOW) is 2026-07-15T18:30:00Z, so this dueDate falls AFTER it → correctly
    // due-today, not overdue. This test only passes with the IST-anchored `windows()`.
    sendResendEmailMock.mockReset().mockResolvedValue(true)
    const now = new Date('2026-07-16T06:00:00.000Z')
    const dueTodayIST = new Date('2026-07-15T20:30:00.000Z')
    await Todo.create({ orgId: 'org-n', scope: 'personal', title: 'ist-boundary-item', createdBy: 'vk', dueDate: dueTodayIST })
    const r = await todoDigestSweep('org-n', now)
    expect(r.sent).toBe(1)
    const html = sendResendEmailMock.mock.calls[0][2] as string
    expect(html).toContain('Due today / tomorrow (1)')
    expect(html).toContain('ist-boundary-item')
    expect(html).not.toContain('Overdue')
  })
})
