import { beforeEach, describe, expect, it } from 'vitest'
import { connectDB } from './db'
import ProductLaunch from './models/ProductLaunch'
import { LAUNCH_STAGES } from './constants/launchStages'
import { LAUNCH_TEMPLATE } from './constants/launchTemplate'
import { stageTone, launchCounts, itemLink, seedItemsFromTemplate } from './services/productLaunch'
import { as, anon, expectDenied, makeOrg } from './test/http'

// Product Launch tracker (NPD pipeline). Two layers:
//   L1 — the pure read model (stageTone / launchCounts / template seeding)
//   L2 — the HTTP contract: role gating, tenant isolation, atomic item writes.
//
// This tracker is deliberately NOT tied to MFlow's config/production side: no clientSku, no
// grainVariety, no client FK, and marking a launch live verifies nothing. See ProductLaunch.ts.

const DAY = 24 * 60 * 60 * 1000
const now = new Date('2026-08-30T06:00:00Z')          // 11:30 IST — mid-day, so IST-day maths is visible
const item = (o: Partial<any> = {}) => ({ key: o.key ?? 'k', stage: o.stage ?? 'concept', status: o.status ?? 'open', dueDate: o.dueDate ?? null })

describe('stageTone — one rule, no ordering in it', () => {
  it('blocked beats overdue beats complete', () => {
    const overdue = item({ key: 'a', dueDate: new Date(now.getTime() - 5 * DAY) })
    const blocked = item({ key: 'b', status: 'blocked' })
    const done = item({ key: 'c', status: 'done' })
    expect(stageTone([done, overdue, blocked], now)).toBe('blocked')
    expect(stageTone([done, overdue], now)).toBe('late')
    expect(stageTone([done], now)).toBe('ok')
    expect(stageTone([done, item({ key: 'd' })], now)).toBe('idle')
  })
  it('a stage of all-n/a items is dashed, not green', () => {
    expect(stageTone([item({ status: 'na' }), item({ key: 'x', status: 'na' })], now)).toBe('na')
  })
  it('an empty stage asserts nothing', () => {
    expect(stageTone([], now)).toBe('idle')
  })
  it('an item due TODAY is not yet overdue; yesterday is', () => {
    // 30 Aug 2026, 23:00 IST — same IST day as `now`, so still not late.
    expect(stageTone([item({ dueDate: new Date('2026-08-30T17:30:00Z') })], now)).toBe('idle')
    expect(stageTone([item({ dueDate: new Date('2026-08-29T17:00:00Z') })], now)).toBe('late')
  })
  it('a done or n/a item is never counted overdue', () => {
    const past = new Date(now.getTime() - 5 * DAY)
    expect(stageTone([item({ status: 'done', dueDate: past })], now)).toBe('ok')
    expect(stageTone([item({ status: 'na', dueDate: past })], now)).toBe('na')
  })
})

describe('launchCounts — n/a is not work', () => {
  it('excludes n/a from BOTH numerator and denominator', () => {
    const c = launchCounts([
      item({ key: '1', status: 'done' }), item({ key: '2', status: 'done' }),
      item({ key: '3', status: 'open' }), item({ key: '4', status: 'blocked' }),
      item({ key: '5', status: 'na' }), item({ key: '6', status: 'na' }),
      item({ key: '7', status: 'open', dueDate: new Date(now.getTime() - DAY) }),
    ], now)
    expect(c).toEqual({ total: 5, done: 2, open: 2, blocked: 1, overdue: 1 })
  })
})

describe('marketing stage', () => {
  it('seeds only the four that happen on EVERY launch — the rest are added per launch', () => {
    const marketing = seedItemsFromTemplate().filter(i => i.stage === 'marketing')
    expect(marketing).toHaveLength(4)
    // Influencer tie-ups / recurring series / per-channel creatives are deliberately NOT seeded:
    // they apply to a minority of launches, and seeding them would make marking n/a routine work.
    expect(marketing.map(i => i.title).join(' ').toLowerCase()).not.toContain('influencer')
  })
  it('sits between pilot and live — the campaign is ready before the product goes live', () => {
    expect(LAUNCH_STAGES.indexOf('marketing')).toBe(LAUNCH_STAGES.indexOf('pilot') + 1)
    expect(LAUNCH_STAGES.indexOf('live')).toBe(LAUNCH_STAGES.indexOf('marketing') + 1)
  })
  it('is a CHECKLIST — no marketing item links into the storefront send paths', () => {
    // WhatsApp/push/coupons exist for real (WATI, FCM). This tile must never reach into them.
    for (const t of LAUNCH_TEMPLATE.filter(t => t.stage === 'marketing')) expect(t.link).toBeUndefined()
  })
})

describe('template', () => {
  it('seeds 21 open items with unique keys across the ten stages', () => {
    const items = seedItemsFromTemplate()
    expect(items).toHaveLength(21)
    expect(new Set(items.map(i => i.key)).size).toBe(21)
    expect(items.every(i => i.status === 'open')).toBe(true)
    expect(new Set(items.map(i => i.stage))).toEqual(new Set(LAUNCH_STAGES))
    // Every declared link is a real canonical path, not a redirect.
    for (const t of LAUNCH_TEMPLATE) {
      if (t.link) expect(t.link).not.toMatch(/^\/(config|sku-catalog)$/)
    }
  })
})

describe('item links', () => {
  it('passes a page link straight through, and an absent one as null', () => {
    expect(itemLink('/quality/lab-orders')).toBe('/quality/lab-orders')
    expect(itemLink('')).toBeNull()
    expect(itemLink(undefined)).toBeNull()
  })
})

// ---- L2 route contract --------------------------------------------------------------------------

let orgId = '', orgB = ''
const pm = () => as({ uid: 'pm', roles: ['plant_manager'], orgId, displayName: 'Boss' })
const om = () => as({ uid: 'om', roles: ['ops_manager'], orgId })
const qm = () => as({ uid: 'qm', roles: ['quality_manager'], orgId })
const inv = () => as({ uid: 'inv', roles: ['inventory_manager'], orgId })
const packer = () => as({ uid: 'pk', roles: ['packer'], orgId })
const pmB = () => as({ uid: 'pmb', roles: ['plant_manager'], orgId: orgB })

beforeEach(async () => { await connectDB(); orgId = await makeOrg(); orgB = await makeOrg() })

const create = (body: Record<string, unknown> = {}) =>
  pm().post('/api/launches').send({ name: 'Ragi Pancake Mix 250g', targetChannel: 'FirstClub', ...body })

describe('access', () => {
  it('is managers only — inventory_manager is deliberately excluded', async () => {
    expect((await anon().get('/api/launches')).status).toBe(401)
    for (const who of [inv, packer]) {
      expectDenied(await who().get('/api/launches'), [403])
      expectDenied(await who().post('/api/launches').send({ name: 'X' }), [403])
    }
    expect((await om().get('/api/launches')).status).toBe(200)
    // quality_manager joined NPD_ROLES 2026-12-11.
    expect((await qm().get('/api/launches')).status).toBe(200)
  })
  it('gates every write route, not just the list', async () => {
    const id = (await create()).body._id
    expectDenied(await inv().patch(`/api/launches/${id}`).send({ name: 'Y' }), [403])
    expectDenied(await inv().post(`/api/launches/${id}/items`).send({ stage: 'concept', title: 'X' }), [403])
    expectDenied(await inv().patch(`/api/launches/${id}/items/bench_trial`).send({ status: 'done' }), [403])
    expectDenied(await inv().delete(`/api/launches/${id}/items/bench_trial`), [403])
  })
})

describe('create + read model', () => {
  it('seeds the template, carries no launch-level stage, and returns per-stage tone + counts', async () => {
    const r = await create({ targetLaunchDate: '2026-11-14' })
    expect(r.status).toBe(201)
    expect(r.body.counts).toEqual({ total: 21, done: 0, open: 21, blocked: 0, overdue: 0 })
    expect(r.body.stages).toHaveLength(10)
    expect(r.body.stages.every((s: any) => s.tone === 'idle')).toBe(true)
    expect(r.body.stage).toBeUndefined()               // a launch has NO stage, by design
    const doc = await ProductLaunch.findById(r.body._id).lean() as any
    expect(doc.orgId).toBe(orgId)
    expect(doc.createdBy).toBe('pm')
    expect(doc.isTest).toBe(false)                     // master/config-like — purge must never touch it
  })
  it('ignores orgId/createdBy/isTest/status and any config fields sent in the body', async () => {
    const r = await create({ orgId: orgB, createdBy: 'someone-else', isTest: true, status: 'live', items: [],
      clientSku: 'SKU-1', grainVariety: 'ragi', clientGstin: '29AAAAA0000A1Z5' })
    const doc = await ProductLaunch.findById(r.body._id).lean() as any
    expect(doc.orgId).toBe(orgId)
    expect(doc.createdBy).toBe('pm')
    expect(doc.isTest).toBe(false)
    expect(doc.status).toBe('active')
    expect(doc.items).toHaveLength(21)
    // The config-side fields are gone from the model entirely, not merely ignored.
    expect(doc.clientSku).toBeUndefined()
    expect(doc.grainVariety).toBeUndefined()
    expect(doc.clientGstin).toBeUndefined()
  })
  it('carries a free-text product category, set at create and editable after', async () => {
    const r = await create({ category: 'mix' })
    expect(r.body.category).toBe('mix')
    const id = r.body._id
    expect((await pm().patch(`/api/launches/${id}`).send({ category: 'snack' })).body.category).toBe('snack')
    expect((await pm().patch(`/api/launches/${id}`).send({ category: '' })).body.category).toBe('')
    // Uncategorised is the default, not an error — the field is optional.
    expect((await create()).body.category).toBe('')
  })
  it('requires a name and rejects an unparseable date', async () => {
    expect((await pm().post('/api/launches').send({ name: '  ' })).status).toBe(400)
    expect((await create({ targetLaunchDate: 'someday' })).status).toBe(400)
  })
})

describe('items', () => {
  it('marks an item done atomically and stamps who/when; un-doing clears the stamp', async () => {
    const id = (await create()).body._id
    const r = await pm().patch(`/api/launches/${id}/items/bench_trial`).send({ status: 'done' })
    expect(r.status).toBe(200)
    const done = r.body.stages.find((s: any) => s.stage === 'formulation').items.find((i: any) => i.key === 'bench_trial')
    expect(done.status).toBe('done')
    expect(done.completedBy).toBe('pm')
    expect(done.completedAt).toBeTruthy()
    expect(r.body.counts.done).toBe(1)

    const back = await pm().patch(`/api/launches/${id}/items/bench_trial`).send({ status: 'open' })
    const reopened = back.body.stages.find((s: any) => s.stage === 'formulation').items.find((i: any) => i.key === 'bench_trial')
    expect(reopened.completedAt).toBeNull()
    expect(reopened.completedBy).toBeNull()
  })
  it('carries an external owner by name alone, with no MFlow user behind it', async () => {
    const id = (await create()).body._id
    const r = await pm().patch(`/api/launches/${id}/items/shelf_life_study`)
      .send({ ownerName: 'Sigma Lab (ext)', status: 'blocked', blockedReason: 'awaiting 18d study' })
    const it = r.body.stages.find((s: any) => s.stage === 'compliance').items.find((i: any) => i.key === 'shelf_life_study')
    expect(it.ownerUid).toBe('')
    expect(it.ownerName).toBe('Sigma Lab (ext)')
    expect(r.body.stages.find((s: any) => s.stage === 'compliance').tone).toBe('blocked')
    // Unblocking clears the stale reason.
    const cleared = await pm().patch(`/api/launches/${id}/items/shelf_life_study`).send({ status: 'open' })
    expect(cleared.body.stages.find((s: any) => s.stage === 'compliance').items
      .find((i: any) => i.key === 'shelf_life_study').blockedReason).toBe('')
  })
  it('adds an ad-hoc item with a free-text link that survives round-trip, and de-duplicates its key', async () => {
    const id = (await create()).body._id
    const a = await pm().post(`/api/launches/${id}/items`).send({ stage: 'packaging', title: 'Artwork brief', link: '/purchasing' })
    expect(a.status).toBe(201)
    expect(a.body.key).toBe('artwork_brief')
    const b = await pm().post(`/api/launches/${id}/items`).send({ stage: 'packaging', title: 'Artwork brief' })
    expect(b.body.key).toBe('artwork_brief_2')
    const pack = b.body.launch.stages.find((s: any) => s.stage === 'packaging')
    expect(pack.items.find((i: any) => i.key === 'artwork_brief').link).toBe('/purchasing')
    expect(pack.total).toBe(5)
  })
  it('attaches an external artwork link to a task, and edits it later', async () => {
    const id = (await create()).body._id
    const canva = 'https://www.canva.com/design/DAF123/view'
    const artworkOf = (body: any) => body.stages.find((s: any) => s.stage === 'packaging')
      .items.find((i: any) => i.key === 'artwork_approved')

    const r = await pm().patch(`/api/launches/${id}/items/artwork_approved`).send({ link: canva })
    expect(artworkOf(r.body).link).toBe(canva)
    // Re-pointing at a new design, and clearing it, both work.
    const moved = await pm().patch(`/api/launches/${id}/items/artwork_approved`).send({ link: '/purchasing' })
    expect(artworkOf(moved.body).link).toBe('/purchasing')
    expect(artworkOf((await pm().patch(`/api/launches/${id}/items/artwork_approved`).send({ link: '' })).body).link).toBeNull()
  })
  it('refuses a link that is not an in-app path or an http(s) URL', async () => {
    const id = (await create()).body._id
    const linkOf = async () => (await pm().get(`/api/launches/${id}`)).body
      .stages.find((s: any) => s.stage === 'packaging').items.find((i: any) => i.key === 'artwork_approved').link
    // These land in an href — a javascript:/data: URL would be script injection. Stored as no link.
    for (const bad of ['javascript:alert(1)', 'JavaScript:alert(1)', 'data:text/html,<script>x</script>', '//evil.example.com', 'ftp://x/y']) {
      await pm().patch(`/api/launches/${id}/items/artwork_approved`).send({ link: bad })
      expect(await linkOf(), `expected ${bad} to be rejected`).toBeNull()
    }
    // An ad-hoc item's link is gated the same way.
    const adhoc = await pm().post(`/api/launches/${id}/items`).send({ stage: 'packaging', title: 'Bad', link: 'javascript:alert(1)' })
    expect(adhoc.body.launch.stages.find((s: any) => s.stage === 'packaging')
      .items.find((i: any) => i.key === 'bad').link).toBeNull()
  })
  it('rejects an unknown stage or status, and 404s an unknown item key', async () => {
    const id = (await create()).body._id
    expect((await pm().post(`/api/launches/${id}/items`).send({ stage: 'launchpad', title: 'X' })).status).toBe(400)
    expect((await pm().patch(`/api/launches/${id}/items/bench_trial`).send({ status: 'maybe' })).status).toBe(400)
    expect((await pm().patch(`/api/launches/${id}/items/nope`).send({ status: 'done' })).status).toBe(404)
  })
  it('deletes an item', async () => {
    const id = (await create()).body._id
    const r = await pm().delete(`/api/launches/${id}/items/price_point`)
    expect(r.status).toBe(200)
    expect(r.body.counts.total).toBe(20)
    expect((await pm().delete(`/api/launches/${id}/items/price_point`)).status).toBe(404)
  })
})

describe('launch status', () => {
  it('parks, kills and goes live — marking live is a PLAIN status flip that verifies nothing', async () => {
    const id = (await create()).body._id
    expect((await pm().patch(`/api/launches/${id}`).send({ status: 'parked', statusNote: 'buyer paused' })).body.status).toBe('parked')
    expect((await pm().patch(`/api/launches/${id}`).send({ status: 'killed' })).body.status).toBe('killed')
    // No SKU, no recipe, no BOM, no carton, no quality spec anywhere — and it still goes live. This
    // tracker plans launches; creating the MFlow config rows is separate work, done later.
    expect((await pm().patch(`/api/launches/${id}`).send({ status: 'live' })).body.status).toBe('live')
    expect((await pm().patch(`/api/launches/${id}`).send({ status: 'shipped' })).status).toBe(400)
  })
  it('exposes no go-live endpoint at all', async () => {
    const id = (await create()).body._id
    expect((await pm().post(`/api/launches/${id}/go-live`).send({})).status).toBe(404)
  })
  it('has no hard delete — killed is terminal and stays legible', async () => {
    const id = (await create()).body._id
    await pm().patch(`/api/launches/${id}`).send({ status: 'killed' })
    expect((await pm().delete(`/api/launches/${id}`)).status).toBe(404)   // no such route
    expect(await ProductLaunch.countDocuments({ orgId })).toBe(1)
  })
})

describe('tenant isolation', () => {
  it('never reads, patches or deletes across orgs', async () => {
    const id = (await create()).body._id
    expect((await pmB().get('/api/launches')).body.launches).toHaveLength(0)
    expect((await pmB().get(`/api/launches/${id}`)).status).toBe(404)
    expect((await pmB().patch(`/api/launches/${id}`).send({ name: 'stolen' })).status).toBe(404)
    expect((await pmB().patch(`/api/launches/${id}/items/bench_trial`).send({ status: 'done' })).status).toBe(404)
    expect((await pmB().delete(`/api/launches/${id}/items/bench_trial`)).status).toBe(404)
    expect((await ProductLaunch.findById(id).lean() as any).name).toBe('Ragi Pancake Mix 250g')
  })
})

describe('list', () => {
  it('filters by status and always reports the tab counts', async () => {
    const a = (await create({ name: 'A' })).body._id
    await create({ name: 'B' })
    await pm().patch(`/api/launches/${a}`).send({ status: 'parked' })
    const r = await pm().get('/api/launches?status=active')
    expect(r.body.launches.map((l: any) => l.name)).toEqual(['B'])
    expect(r.body.statusCounts).toEqual({ active: 1, live: 0, parked: 1, killed: 0 })
  })
})
