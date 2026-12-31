import { beforeAll, describe, expect, it } from 'vitest'
import { readFileSync } from 'fs'
import { join } from 'path'
import { connectDB } from './db'
import { as, makeOrg } from './test/http'
import ChannelSale from './models/ChannelSale'
import Organization from './models/Organization'
import { resolveInboundSalesOrg } from './services/inboundSales'

const fixture = (n: string) => readFileSync(join(__dirname, 'test/fixtures', n), 'utf8')
const FULL = 'firstclub-mtd-full.csv'
const PARTIAL = 'firstclub-mtd-partial.csv'

const mgr = (org: string) => ({ roles: ['plant_manager'], orgId: org })
const ops = (org: string) => ({ roles: ['ops_manager'], orgId: org })
const packer = (org: string) => ({ roles: ['packer'], orgId: org })

describe('channel sales routes', () => {
  beforeAll(async () => { await connectDB() })

  it('uploads, then reports analytics over the ingested month', async () => {
    const org = await makeOrg()
    const up = await as(mgr(org)).post('/api/channel-sales/upload')
      .send({ csv: fixture(FULL), filename: 'MTD (1).csv' })
    expect(up.status).toBe(200)
    expect(up.body.inserted).toBe(1087)

    const a = await as(mgr(org)).get('/api/channel-sales/analytics')
    expect(a.status).toBe(200)
    expect(a.body.summary.units).toBe(15678)
    expect(a.body.summary.gmv).toBe(3262882)
    expect(a.body.products).toHaveLength(32)
    expect(a.body.window).toEqual({ from: '2026-08-01', to: '2026-08-31', days: 31 })
  })

  it('a second overlapping upload adds only new days', async () => {
    const org = await makeOrg()
    await as(mgr(org)).post('/api/channel-sales/upload').send({ csv: fixture(PARTIAL), filename: 'p.csv' })
    const up = await as(mgr(org)).post('/api/channel-sales/upload').send({ csv: fixture(FULL), filename: 'f.csv' })
    expect(up.body).toMatchObject({ inserted: 268, unchanged: 819, updated: 0 })
    const a = await as(mgr(org)).get('/api/channel-sales/analytics')
    expect(a.body.summary.units).toBe(15678)
  })

  it('filters by date window and by city', async () => {
    const org = await makeOrg()
    await as(mgr(org)).post('/api/channel-sales/upload').send({ csv: fixture(FULL), filename: 'f.csv' })

    const w = await as(mgr(org)).get('/api/channel-sales/analytics?from=2026-08-01&to=2026-08-23')
    expect(w.body.summary.units).toBe(11791)          // matches the 1–23 report exactly
    expect(w.body.window).toEqual({ from: '2026-08-01', to: '2026-08-23', days: 23 })

    const all = await as(mgr(org)).get('/api/channel-sales/analytics')
    const blr = await as(mgr(org)).get('/api/channel-sales/analytics?city=BLR')
    const hyd = await as(mgr(org)).get('/api/channel-sales/analytics?city=hyd')
    expect(blr.body.summary.units + hyd.body.summary.units).toBe(all.body.summary.units)
    expect(blr.body.cities.map((c: any) => c.city)).toEqual(['BLR'])
  })

  it('coverage describes what has been ingested', async () => {
    const org = await makeOrg()
    await as(mgr(org)).post('/api/channel-sales/upload').send({ csv: fixture(PARTIAL), filename: 'p.csv' })
    const c = await as(mgr(org)).get('/api/channel-sales/coverage')
    expect(c.body).toMatchObject({ from: '2026-08-01', to: '2026-08-23', days: 23, rows: 819 })
    expect(c.body.cities).toEqual(['BLR', 'HYD'])
  })

  it('rows endpoint returns the audit trail behind one product', async () => {
    const org = await makeOrg()
    await as(mgr(org)).post('/api/channel-sales/upload').send({ csv: fixture(FULL), filename: 'f.csv' })
    const a = await as(mgr(org)).get('/api/channel-sales/analytics')
    const top = a.body.products[0]
    const r = await as(mgr(org)).get(`/api/channel-sales/rows?productName=${encodeURIComponent(top.productName)}`)
    expect(r.status).toBe(200)
    expect(r.body.rows.reduce((s: number, x: any) => s + x.units, 0)).toBe(top.units)
    const bad = await as(mgr(org)).get('/api/channel-sales/rows')
    expect(bad.status).toBe(400)
  })

  it('is plant_manager only — ops_manager and a packer are both refused', async () => {
    const org = await makeOrg()
    await as(mgr(org)).post('/api/channel-sales/upload').send({ csv: fixture(PARTIAL), filename: 'p.csv' })
    // ops_manager sees the Demand dashboard but NOT channel sell-through (deliberate, 2026-09-07).
    expect((await as(ops(org)).get('/api/channel-sales/analytics')).status).toBe(403)
    expect((await as(ops(org)).get('/api/channel-sales/coverage')).status).toBe(403)
    expect((await as(ops(org)).post('/api/channel-sales/upload').send({ csv: fixture(PARTIAL) })).status).toBe(403)
    expect((await as(ops(org)).get('/api/channel-sales/rows?productName=x')).status).toBe(403)
    expect((await as(packer(org)).get('/api/channel-sales/analytics')).status).toBe(403)
    expect((await as(packer(org)).get('/api/channel-sales/coverage')).status).toBe(403)
    expect((await as(packer(org)).post('/api/channel-sales/upload').send({ csv: fixture(PARTIAL) })).status).toBe(403)
  })

  it('never leaks another org\'s sales', async () => {
    const [a, b] = [await makeOrg(), await makeOrg()]
    await as(mgr(a)).post('/api/channel-sales/upload').send({ csv: fixture(FULL), filename: 'f.csv' })
    const seen = await as(mgr(b)).get('/api/channel-sales/analytics')
    expect(seen.body.summary.units).toBe(0)
    expect(seen.body.window).toBeNull()
  })

  it('keeps Blinkit and FirstClub apart on every read, defaulting to FirstClub', async () => {
    const org = await makeOrg()
    await as(mgr(org)).post('/api/channel-sales/upload').send({ csv: fixture(FULL), filename: 'f.csv' })
    const day = (d: string) => new Date(`${d}T00:00:00.000Z`)
    await ChannelSale.create([
      { orgId: org, channel: 'blinkit', saleDate: day('2026-08-10'), channelSku: '1', productName: 'Chilla Mix', city: 'BENGALURU', units: 2, gmv: 300 },
      { orgId: org, channel: 'blinkit', saleDate: day('2026-08-11'), channelSku: '1', productName: 'Chilla Mix', city: 'HYDERABAD', units: 1, gmv: 150 },
    ])
    const get = (path: string) => as(mgr(org)).get(`/api/channel-sales/${path}`)
    expect((await get('coverage?channel=blinkit')).body).toMatchObject({ rows: 2, cities: ['BENGALURU', 'HYDERABAD'] })
    expect((await get('analytics?channel=blinkit')).body.summary).toMatchObject({ units: 3, gmv: 450 })
    expect((await get('analytics?channel=blinkit&city=HYDERABAD')).body.summary.units).toBe(1)
    expect((await get('rows?channel=blinkit&productName=Chilla%20Mix')).body.rows).toHaveLength(2)
    expect((await get('analytics')).body.summary.units).toBe(15678)
    expect((await get('pdf?channel=blinkit')).headers['content-disposition']).toContain('channel-sales-blinkit-')
  })

  it('rejects an empty or structurally wrong file with a reason, and stores nothing', async () => {
    const org = await makeOrg()
    expect((await as(mgr(org)).post('/api/channel-sales/upload').send({ csv: '' })).status).toBe(400)
    const bad = await as(mgr(org)).post('/api/channel-sales/upload')
      .send({ csv: 'foo,bar\n1,2', filename: 'wrong.csv' })
    expect(bad.status).toBe(400)
    expect(bad.body).toMatchObject({ error: 'parse_failed' })
    expect(bad.body.reason).toMatch(/missing_columns/)
    expect((await as(mgr(org)).get('/api/channel-sales/coverage')).body.rows).toBe(0)
  })
})

describe('inbound sales address routing', () => {
  beforeAll(async () => { await connectDB() })

  it('maps a recipient address to its org, ignoring unclaimed and disabled addresses', async () => {
    const org = await makeOrg()
    await Organization.updateOne({ slug: org }, {
      $set: {
        'settings.inboundSales': {
          enabled: true, address: `sales-${org}@nexaawiot.resend.app`,
          allowedSenders: ['tahsin@millstory.in'], channel: 'firstclub',
        },
      },
    })
    expect(await resolveInboundSalesOrg([`sales-${org}@nexaawiot.resend.app`]))
      .toMatchObject({ orgId: org, channel: 'firstclub' })
    // Plus-addressing still resolves to the base mailbox.
    expect(await resolveInboundSalesOrg([`sales-${org}+aug@nexaawiot.resend.app`]))
      .toMatchObject({ orgId: org })
    // An address no org claims must fall through, so PO/GRN still get their mail.
    expect(await resolveInboundSalesOrg(['po-millstory@nexaawiot.resend.app'])).toBeNull()
    expect(await resolveInboundSalesOrg([])).toBeNull()

    await Organization.updateOne({ slug: org }, { $set: { 'settings.inboundSales.enabled': false } })
    expect(await resolveInboundSalesOrg([`sales-${org}@nexaawiot.resend.app`])).toBeNull()
  })
})
