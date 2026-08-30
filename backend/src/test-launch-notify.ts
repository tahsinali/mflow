import { beforeEach, describe, expect, it, vi } from 'vitest'
import { connectDB } from './db'
import { makeOrg, makeUser } from './test/http'
import ProductLaunch from './models/ProductLaunch'

// The launch tracker's two email pipelines. Delivery only — nothing here is load-bearing for the
// board's correctness. What matters is that mail goes to the RIGHT people, exactly once, and stays
// quiet when there is nothing wrong.

const sent: { to: string[]; subject: string; html: string }[] = []
vi.mock('./services/email', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./services/email')>()
  return {
    ...actual,
    sendResendEmail: async (to: string[], subject: string, html: string) => {
      sent.push({ to, subject, html }); return true
    },
  }
})
import { sweepDueToday, sendWeeklyDigest } from './services/launchNotify'

let orgId = ''
const DAY = 24 * 60 * 60 * 1000
const now = new Date('2026-08-30T06:00:00Z')                 // 11:30 IST
const istDay = (offset: number) => new Date(now.getTime() + offset * DAY)

beforeEach(async () => {
  await connectDB(); sent.length = 0; orgId = await makeOrg()
})

const seedPeople = async () => {
  await makeUser(orgId, { firebaseUid: 'priya', email: 'priya@millstory.in', roles: ['npd_manager'] })
  // A plant_manager who must NOT be mailed — Tahsin: "i dont want plant manager to get it."
  await makeUser(orgId, { firebaseUid: 'boss', email: 'boss@millstory.in', roles: ['plant_manager'] })
  await makeUser(orgId, { firebaseUid: 'zara', email: 'zara@millstory.in', roles: ['ops_manager'] })
}

const launch = (items: any[], over: Record<string, unknown> = {}) => ProductLaunch.create({
  orgId, name: 'Ragi Pancake Mix 250g', status: 'active', createdBy: 'seed',
  targetLaunchDate: istDay(30), items, ...over,
})
const item = (o: any) => ({
  key: o.k, stage: o.stage ?? 'packaging', title: o.t, status: o.status ?? 'open',
  ownerUid: o.uid ?? '', ownerName: o.on ?? '', dueDate: o.due ?? null,
  notes: '', blockedReason: o.why ?? '', link: o.link ?? '', dueNotifiedOn: o.notified ?? '',
})

describe('due-day nudge', () => {
  it('mails the OWNER and the NPD manager — and never the plant manager', async () => {
    await seedPeople()
    await launch([item({ k: 'art', t: 'Front label artwork', uid: 'zara', due: istDay(0) })])
    const r = await sweepDueToday(orgId, now)
    expect(r).toMatchObject({ due: 1, emailed: 1 })
    expect(sent).toHaveLength(1)
    expect([...sent[0].to].sort()).toEqual(['priya@millstory.in', 'zara@millstory.in'])
    expect(sent[0].to).not.toContain('boss@millstory.in')
    expect(sent[0].subject).toBe('Due today: Front label artwork — Ragi Pancake Mix 250g')
  })

  it('is idempotent within the day — a second run mails nobody', async () => {
    await seedPeople()
    await launch([item({ k: 'art', t: 'Artwork', uid: 'zara', due: istDay(0) })])
    expect((await sweepDueToday(orgId, now)).emailed).toBe(1)
    sent.length = 0
    const again = await sweepDueToday(orgId, now)
    expect(again.due).toBe(1)          // still reported as due…
    expect(again.emailed).toBe(0)      // …but not mailed twice
    expect(sent).toHaveLength(0)
  })

  it('nudges only on the due DAY — not before, not after', async () => {
    await seedPeople()
    await launch([
      item({ k: 'tomorrow', t: 'Later', uid: 'zara', due: istDay(1) }),
      item({ k: 'yesterday', t: 'Slipped', uid: 'zara', due: istDay(-1) }),
    ])
    const r = await sweepDueToday(orgId, now)
    expect(r).toMatchObject({ due: 0, emailed: 0 })
    expect(sent).toHaveLength(0)       // ongoing slippage is the weekly digest's job
  })

  it('says nothing about a task that is already done, or marked n/a', async () => {
    await seedPeople()
    await launch([
      item({ k: 'a', t: 'Done', uid: 'zara', due: istDay(0), status: 'done' }),
      item({ k: 'b', t: 'NA', uid: 'zara', due: istDay(0), status: 'na' }),
    ])
    expect(await sweepDueToday(orgId, now)).toMatchObject({ due: 0, emailed: 0 })
  })

  it('an EXTERNAL owner has no address, so the NPD manager is told who is sitting on it', async () => {
    await seedPeople()
    await launch([item({ k: 'lab', t: 'Shelf-life study', on: 'Sigma Lab (ext)', due: istDay(0) })])
    await sweepDueToday(orgId, now)
    expect(sent[0].to).toEqual(['priya@millstory.in'])
    expect(sent[0].html).toContain('Sigma Lab (ext)')
  })

  it('a blocked task due today carries its reason', async () => {
    await seedPeople()
    await launch([item({ k: 'lab', t: 'Study', uid: 'zara', due: istDay(0), status: 'blocked', why: 'lab has not started' })])
    await sweepDueToday(orgId, now)
    expect(sent[0].html).toContain('lab has not started')
  })

  it('ignores launches that are not active, and never mails another org', async () => {
    await seedPeople()
    await launch([item({ k: 'a', t: 'Parked work', uid: 'zara', due: istDay(0) })], { status: 'parked' })
    expect(await sweepDueToday(orgId, now)).toMatchObject({ due: 0, emailed: 0 })

    const otherOrg = await makeOrg()
    await ProductLaunch.create({ orgId: otherOrg, name: 'Other', status: 'active', createdBy: 's',
      items: [item({ k: 'x', t: 'Theirs', uid: 'zara', due: istDay(0) })] })
    expect(await sweepDueToday(orgId, now)).toMatchObject({ due: 0, emailed: 0 })
    expect(sent).toHaveLength(0)
  })

  it('with no NPD manager and an unreachable owner, it stamps rather than retrying forever', async () => {
    await launch([item({ k: 'lab', t: 'Study', on: 'Sigma Lab (ext)', due: istDay(0) })])
    expect(await sweepDueToday(orgId, now)).toMatchObject({ due: 1, emailed: 0 })
    const doc = await ProductLaunch.findOne({ orgId }).lean() as any
    expect(doc.items[0].dueNotifiedOn).toBe('2026-08-30')
  })
})

describe('weekly digest', () => {
  it('goes to the NPD manager alone and leads with what needs attention', async () => {
    await seedPeople()
    await launch([
      item({ k: 'a', t: 'Channel agreed', status: 'done' }),
      item({ k: 'b', t: 'Shelf-life study', on: 'Sigma Lab (ext)', status: 'blocked', why: 'awaiting study' }),
      item({ k: 'c', t: 'Margin approved', uid: 'zara', due: istDay(-9) }),
    ])
    const r = await sendWeeklyDigest(orgId, now)
    expect(r).toMatchObject({ launches: 1, blocked: 1, overdue: 1, sent: true })
    expect(sent[0].to).toEqual(['priya@millstory.in'])
    expect(sent[0].subject).toBe('NPD weekly — 1 blocked, 1 overdue')
    expect(sent[0].html).toContain('Shelf-life study')
    expect(sent[0].html).toContain('awaiting study')
    expect(sent[0].html).toContain('9d late')
    expect(sent[0].html).toContain('1 of 3 done')
  })

  it('a healthy launch gets one quiet line, not a list', async () => {
    await seedPeople()
    await launch([item({ k: 'a', t: 'Channel agreed', status: 'done' })])
    expect(await sendWeeklyDigest(orgId, now)).toMatchObject({ blocked: 0, overdue: 0, sent: true })
    expect(sent[0].subject).toBe('NPD weekly — all on track')
    expect(sent[0].html).toContain('On track.')
  })

  it('counts a blocked AND overdue task as ONE problem, not two lines', async () => {
    await seedPeople()
    await launch([item({ k: 'b', t: 'Stuck', uid: 'zara', status: 'blocked', due: istDay(-3) })])
    await sendWeeklyDigest(orgId, now)
    expect(sent[0].html.match(/<li>/g) ?? []).toHaveLength(1)
  })

  it('sends nothing when there is no NPD manager, or no active launch', async () => {
    await launch([item({ k: 'a', t: 'x', due: istDay(-1) })])
    expect(await sendWeeklyDigest(orgId, now)).toMatchObject({ sent: false })

    await seedPeople()
    await ProductLaunch.deleteMany({ orgId })
    expect(await sendWeeklyDigest(orgId, now)).toMatchObject({ launches: 0, sent: false })
    expect(sent).toHaveLength(0)
  })
})
