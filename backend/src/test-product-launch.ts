import { beforeEach, describe, expect, it } from 'vitest'
import mongoose from 'mongoose'
import { connectDB } from './db'
import ProductLaunch from './models/ProductLaunch'
import ClientSkuMapping from './models/ClientSkuMapping'
import ProductConfig from './models/ProductConfig'
import MaterialBom from './models/MaterialBom'
import CartonConfig from './models/CartonConfig'
import QualitySpec from './models/QualitySpec'
import { LAUNCH_STAGES } from './constants/launchStages'
import { LAUNCH_TEMPLATE } from './constants/launchTemplate'
import { stageTone, launchCounts, resolveItemLink, seedItemsFromTemplate } from './services/productLaunch'
import { as, anon, expectDenied, makeOrg } from './test/http'

// Product Launch tracker (NPD pipeline). Two layers:
//   L1 — the pure read model (stageTone / launchCounts / link resolution / template seeding)
//   L2 — the HTTP contract: role gating, tenant isolation, atomic item writes, verified go-live.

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

describe('template', () => {
  it('seeds 17 open items with unique keys across the nine stages', () => {
    const items = seedItemsFromTemplate()
    expect(items).toHaveLength(17)
    expect(new Set(items.map(i => i.key)).size).toBe(17)
    expect(items.every(i => i.status === 'open')).toBe(true)
    expect(new Set(items.map(i => i.stage))).toEqual(new Set(LAUNCH_STAGES))
    // Every declared link is a real canonical path, not a redirect.
    for (const t of LAUNCH_TEMPLATE) {
      if (t.link) expect(t.link).not.toMatch(/^\/(config|sku-catalog)$/)
    }
  })
})

describe('link resolution', () => {
  const launch = { clientSku: 'SKU-1 A', grainVariety: 'ragi' }
  it('substitutes tokens from the launch and url-encodes them', () => {
    expect(resolveItemLink('/finished-goods/config?sku=:clientSku', launch)).toBe('/finished-goods/config?sku=SKU-1%20A')
    expect(resolveItemLink('/intermediate-goods/config?p=:grainVariety', launch)).toBe('/intermediate-goods/config?p=ragi')
  })
  it('yields NO link (not a broken path) when the launch does not carry the value yet', () => {
    expect(resolveItemLink('/finished-goods/config?sku=:clientSku', { clientSku: null, grainVariety: 'ragi' })).toBeNull()
  })
  it('passes a token-free link through unchanged, and an empty one as null', () => {
    expect(resolveItemLink('/quality/lab-orders', launch)).toBe('/quality/lab-orders')
    expect(resolveItemLink('', launch)).toBeNull()
    expect(resolveItemLink(undefined, launch)).toBeNull()
  })
})

// ---- L2 route contract --------------------------------------------------------------------------

let orgId = '', orgB = ''
const pm = () => as({ uid: 'pm', roles: ['plant_manager'], orgId, displayName: 'Boss' })
const om = () => as({ uid: 'om', roles: ['ops_manager'], orgId })
const qm = () => as({ uid: 'qm', roles: ['quality_manager'], orgId })
const packer = () => as({ uid: 'pk', roles: ['packer'], orgId })
const pmB = () => as({ uid: 'pmb', roles: ['plant_manager'], orgId: orgB })

beforeEach(async () => { await connectDB(); orgId = await makeOrg(); orgB = await makeOrg() })

const create = (body: Record<string, unknown> = {}) =>
  pm().post('/api/launches').send({ name: 'Ragi Pancake Mix 250g', targetChannel: 'FirstClub', ...body })

describe('access', () => {
  it('is managers only — quality_manager is deliberately excluded', async () => {
    expect((await anon().get('/api/launches')).status).toBe(401)
    for (const who of [qm, packer]) {
      expectDenied(await who().get('/api/launches'), [403])
      expectDenied(await who().post('/api/launches').send({ name: 'X' }), [403])
    }
    expect((await om().get('/api/launches')).status).toBe(200)
  })
  it('gates every write route, not just the list', async () => {
    const id = (await create()).body._id
    expectDenied(await qm().patch(`/api/launches/${id}`).send({ name: 'Y' }), [403])
    expectDenied(await qm().post(`/api/launches/${id}/items`).send({ stage: 'concept', title: 'X' }), [403])
    expectDenied(await qm().patch(`/api/launches/${id}/items/bench_trial`).send({ status: 'done' }), [403])
    expectDenied(await qm().delete(`/api/launches/${id}/items/bench_trial`), [403])
    expectDenied(await qm().post(`/api/launches/${id}/go-live`).send({}), [403])
  })
})

describe('create + read model', () => {
  it('seeds the template, carries no launch-level stage, and returns per-stage tone + counts', async () => {
    const r = await create({ targetLaunchDate: '2026-11-14' })
    expect(r.status).toBe(201)
    expect(r.body.counts).toEqual({ total: 17, done: 0, open: 17, blocked: 0, overdue: 0 })
    expect(r.body.stages).toHaveLength(9)
    expect(r.body.stages.every((s: any) => s.tone === 'idle')).toBe(true)
    expect(r.body.stage).toBeUndefined()               // a launch has NO stage, by design
    const doc = await ProductLaunch.findById(r.body._id).lean() as any
    expect(doc.orgId).toBe(orgId)
    expect(doc.createdBy).toBe('pm')
    expect(doc.isTest).toBe(false)                     // master/config-like — purge must never touch it
  })
  it('ignores orgId/createdBy/isTest/status sent in the body', async () => {
    const r = await create({ orgId: orgB, createdBy: 'someone-else', isTest: true, status: 'live', items: [] })
    const doc = await ProductLaunch.findById(r.body._id).lean() as any
    expect(doc.orgId).toBe(orgId)
    expect(doc.createdBy).toBe('pm')
    expect(doc.isTest).toBe(false)
    expect(doc.status).toBe('active')
    expect(doc.items).toHaveLength(17)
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
    expect(r.body.counts.total).toBe(16)
    expect((await pm().delete(`/api/launches/${id}/items/price_point`)).status).toBe(404)
  })
})

describe('launch status', () => {
  it('parks and kills, but refuses to set live directly — that transition verifies config', async () => {
    const id = (await create()).body._id
    expect((await pm().patch(`/api/launches/${id}`).send({ status: 'parked', statusNote: 'buyer paused' })).body.status).toBe('parked')
    expect((await pm().patch(`/api/launches/${id}`).send({ status: 'killed' })).body.status).toBe('killed')
    expect((await pm().patch(`/api/launches/${id}`).send({ status: 'live' })).status).toBe(400)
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
    expect((await pmB().post(`/api/launches/${id}/go-live`).send({})).status).toBe(404)
    expect((await ProductLaunch.findById(id).lean() as any).name).toBe('Ragi Pancake Mix 250g')
  })
})

// ---- go-live ------------------------------------------------------------------------------------

const SKU = 'SKU-RAGI-250'
const seedMapping = (over: Record<string, unknown> = {}) => ClientSkuMapping.create({
  orgId, clientGstin: '29AAAAA0000A1Z5', clientSku: SKU, productLabel: 'Ragi Pancake Mix 250g',
  grainVariety: 'ragi', packSizeGrams: 250, productionMode: 'in_house', status: 'confirmed', ...over,
})
const seedConfig = (over: Record<string, unknown> = {}) => ProductConfig.create({
  orgId, productKey: 'ragi', rawMaterialId: new mongoose.Types.ObjectId(), needsReview: false, updatedBy: 'seed', ...over,
})
const seedBom = () => MaterialBom.create({
  orgId, productSku: SKU, lines: [{ materialId: new mongoose.Types.ObjectId(), qty: 1 }], updatedBy: 'seed',
})
const seedCarton = () => CartonConfig.create({ orgId, packSizeGrams: 250, packsPerCarton: 20 })
const seedSpec = (over: Record<string, unknown> = {}) => QualitySpec.create({
  orgId, stage: 'intermediate_goods', subjectType: 'product', subjectRef: 'ragi',
  parameter: 'moisture', max: 14, active: true, needsReview: false, ...over,
})
const launchFor = () => create({ clientSku: SKU, clientGstin: '29AAAAA0000A1Z5', grainVariety: 'ragi' })
const missingRows = (body: any) => body.missing.map((m: any) => m.row).sort()

describe('go-live — the one place a half-configured product is stopped', () => {
  it('needs a linked SKU first, and that is not forceable', async () => {
    const id = (await create()).body._id
    const r = await pm().post(`/api/launches/${id}/go-live`).send({ force: true })
    expect(r.status).toBe(409)
    expect(r.body.error).toBe('sku_not_linked')
    expect((await ProductLaunch.findById(id).lean() as any).status).toBe('active')
  })

  it('409s naming EVERY missing row, each with a link to the page that creates it', async () => {
    await seedMapping()
    const id = (await launchFor()).body._id
    const r = await pm().post(`/api/launches/${id}/go-live`).send({})
    expect(r.status).toBe(409)
    expect(r.body.error).toBe('config_incomplete')
    expect(missingRows(r.body)).toEqual(['CartonConfig', 'MaterialBom', 'ProductConfig', 'QualitySpec'])
    expect(r.body.missing.every((m: any) => typeof m.link === 'string' && m.link.startsWith('/'))).toBe(true)
    expect((await ProductLaunch.findById(id).lean() as any).status).toBe('active')
  })

  it('an unconfirmed SKU mapping is the only thing reported — nothing downstream can be scoped', async () => {
    await seedMapping({ status: 'pending' })
    const id = (await launchFor()).body._id
    const r = await pm().post(`/api/launches/${id}/go-live`).send({})
    expect(missingRows(r.body)).toEqual(['ClientSkuMapping'])
  })

  it('passes for in_house with the full row set', async () => {
    await Promise.all([seedMapping(), seedConfig(), seedBom(), seedCarton(), seedSpec()])
    const id = (await launchFor()).body._id
    const r = await pm().post(`/api/launches/${id}/go-live`).send({})
    expect(r.status).toBe(200)
    expect(r.body.status).toBe('live')
    expect(r.body.goLiveOverride).toBeNull()
    expect((await pm().post(`/api/launches/${id}/go-live`).send({})).status).toBe(409)  // already_live
  })

  it('rejects a needsReview ProductConfig stub and a recipe-less config', async () => {
    await Promise.all([seedMapping(), seedBom(), seedCarton(), seedSpec()])
    await seedConfig({ needsReview: true })
    const id = (await launchFor()).body._id
    expect(missingRows((await pm().post(`/api/launches/${id}/go-live`).send({})).body)).toEqual(['ProductConfig'])

    await ProductConfig.updateOne({ orgId, productKey: 'ragi' }, { $set: { needsReview: false }, $unset: { rawMaterialId: 1 } })
    expect(missingRows((await pm().post(`/api/launches/${id}/go-live`).send({})).body)).toEqual(['ProductConfig'])
  })

  it('rejects an UNREVIEWED quality spec — these numbers end up on a customer certificate', async () => {
    await Promise.all([seedMapping(), seedConfig(), seedBom(), seedCarton()])
    await seedSpec({ needsReview: true })
    const id = (await launchFor()).body._id
    expect(missingRows((await pm().post(`/api/launches/${id}/go-live`).send({})).body)).toEqual(['QualitySpec'])
    // …and an inactive one is no spec either.
    await QualitySpec.updateOne({ orgId, subjectRef: 'ragi' }, { $set: { needsReview: false, active: false } })
    expect(missingRows((await pm().post(`/api/launches/${id}/go-live`).send({})).body)).toEqual(['QualitySpec'])
  })

  it('repack skips the quality spec; outsourced needs only a confirmed mapping', async () => {
    await seedMapping({ productionMode: 'repack' })
    await Promise.all([seedConfig(), seedBom(), seedCarton()])
    const repack = (await launchFor()).body._id
    expect((await pm().post(`/api/launches/${repack}/go-live`).send({})).status).toBe(200)

    await ClientSkuMapping.updateOne({ orgId, clientSku: SKU }, { $set: { productionMode: 'outsourced' } })
    await Promise.all([MaterialBom.deleteMany({ orgId }), CartonConfig.deleteMany({ orgId }), ProductConfig.deleteMany({ orgId })])
    const out = (await launchFor()).body._id
    expect((await pm().post(`/api/launches/${out}/go-live`).send({})).status).toBe(200)
  })

  it('force:true goes live but RECORDS the override — knowingly incomplete, not invisible', async () => {
    await seedMapping()
    const id = (await launchFor()).body._id
    const r = await pm().post(`/api/launches/${id}/go-live`).send({ force: true, reason: 'buyer needs stock this week' })
    expect(r.status).toBe(200)
    expect(r.body.status).toBe('live')
    expect(r.body.goLiveOverride.by).toBe('pm')
    expect(r.body.goLiveOverride.reason).toBe('buyer needs stock this week')
    expect([...r.body.goLiveOverride.missing].sort()).toEqual(['CartonConfig', 'MaterialBom', 'ProductConfig', 'QualitySpec'])
  })

  it('never reads another org config rows to satisfy the check', async () => {
    await seedMapping()
    // Everything else exists — but in org B.
    const otherOrg = orgB
    await Promise.all([
      ProductConfig.create({ orgId: otherOrg, productKey: 'ragi', rawMaterialId: new mongoose.Types.ObjectId(), updatedBy: 's' }),
      MaterialBom.create({ orgId: otherOrg, productSku: SKU, lines: [{ materialId: new mongoose.Types.ObjectId(), qty: 1 }], updatedBy: 's' }),
      CartonConfig.create({ orgId: otherOrg, packSizeGrams: 250, packsPerCarton: 20 }),
      QualitySpec.create({ orgId: otherOrg, stage: 'intermediate_goods', subjectType: 'product', subjectRef: 'ragi', parameter: 'moisture', max: 14 }),
    ])
    const id = (await launchFor()).body._id
    expect(missingRows((await pm().post(`/api/launches/${id}/go-live`).send({})).body))
      .toEqual(['CartonConfig', 'MaterialBom', 'ProductConfig', 'QualitySpec'])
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
