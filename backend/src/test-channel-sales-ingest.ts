import { beforeAll, describe, expect, it } from 'vitest'
import { readFileSync } from 'fs'
import { join } from 'path'
import { connectDB } from './db'
import { makeOrg } from './test/http'
import ChannelSale from './models/ChannelSale'
import { ingestChannelSalesCsv } from './services/channelSalesIngest'

const fixture = (n: string) => readFileSync(join(__dirname, 'test/fixtures', n), 'utf8')
const FULL = 'firstclub-mtd-full.csv'         // 1–31 Aug, 1087 rows, 15678 u, ₹3,262,882
const PARTIAL = 'firstclub-mtd-partial.csv'   // 1–23 Aug,  819 rows, 11791 u, ₹2,388,200
const HEADER = 'sale_date,FCN,product_name,Brand,City,Sum of units_sold,Sum of gmv'

const totals = async (orgId: string) => {
  const rows = await ChannelSale.find({ orgId }).lean() as any[]
  return {
    rows: rows.length,
    units: rows.reduce((s, r) => s + r.units, 0),
    gmv: rows.reduce((s, r) => s + r.gmv, 0),
  }
}

describe('channel sales ingest — overlapping reports', () => {
  beforeAll(async () => { await connectDB() })

  it('ingests the full month once', async () => {
    const org = await makeOrg()
    const r = await ingestChannelSalesCsv(org, 'firstclub', fixture(FULL), 'aug-full')
    expect(r.inserted).toBe(1087)
    expect(r.unchanged + r.updated).toBe(0)
    expect(await totals(org)).toEqual({ rows: 1087, units: 15678, gmv: 3262882 })
  })

  it('re-forwarding the SAME report changes nothing', async () => {
    const org = await makeOrg()
    await ingestChannelSalesCsv(org, 'firstclub', fixture(FULL), 'aug-full')
    const again = await ingestChannelSalesCsv(org, 'firstclub', fixture(FULL), 'aug-full-again')
    expect(again.inserted).toBe(0)
    expect(again.updated).toBe(0)
    expect(again.unchanged).toBe(1087)
    expect(await totals(org)).toEqual({ rows: 1087, units: 15678, gmv: 3262882 })
  })

  it('partial then full: the overlap is absorbed, only the new days are added', async () => {
    const org = await makeOrg()
    const a = await ingestChannelSalesCsv(org, 'firstclub', fixture(PARTIAL), 'aug-23')
    expect(a.inserted).toBe(819)
    expect(await totals(org)).toEqual({ rows: 819, units: 11791, gmv: 2388200 })

    const b = await ingestChannelSalesCsv(org, 'firstclub', fixture(FULL), 'aug-31')
    expect(b.inserted).toBe(268)     // only 24–31 Aug is new
    expect(b.unchanged).toBe(819)    // every shared row identical
    expect(b.updated).toBe(0)
    expect(await totals(org)).toEqual({ rows: 1087, units: 15678, gmv: 3262882 })
  })

  it('full then partial (a backlog forwarded OUT OF ORDER) does not erase the later days', async () => {
    const org = await makeOrg()
    await ingestChannelSalesCsv(org, 'firstclub', fixture(FULL), 'aug-31')
    const b = await ingestChannelSalesCsv(org, 'firstclub', fixture(PARTIAL), 'aug-23')
    expect(b.inserted).toBe(0)
    expect(b.unchanged).toBe(819)
    // 24–31 Aug survives: this is the regression guard for the "zero out missing rows" sweep
    // I considered and deliberately did NOT build.
    expect(await totals(org)).toEqual({ rows: 1087, units: 15678, gmv: 3262882 })
  })

  it('ingest is order-independent — both sequences reach identical totals', async () => {
    const [o1, o2] = [await makeOrg(), await makeOrg()]
    await ingestChannelSalesCsv(o1, 'firstclub', fixture(PARTIAL), 'p')
    await ingestChannelSalesCsv(o1, 'firstclub', fixture(FULL), 'f')
    await ingestChannelSalesCsv(o2, 'firstclub', fixture(FULL), 'f')
    await ingestChannelSalesCsv(o2, 'firstclub', fixture(PARTIAL), 'p')
    expect(await totals(o1)).toEqual(await totals(o2))
  })

  it('a genuinely restated row overwrites and is reported, not silently applied', async () => {
    const org = await makeOrg()
    await ingestChannelSalesCsv(org, 'firstclub',
      `${HEADER}\n01-08-2026,"FC1","Ragi 1kg","MS","BLR","10","1000"`, 'v1')
    const r = await ingestChannelSalesCsv(org, 'firstclub',
      `${HEADER}\n01-08-2026,"FC1","Ragi 1kg","MS","BLR","7","700"`, 'v2')
    expect(r.updated).toBe(1)
    expect(r.restatements[0]).toMatchObject({ channelSku: 'FC1', city: 'BLR', from: [10, 1000], to: [7, 700] })
    expect(await totals(org)).toEqual({ rows: 1, units: 7, gmv: 700 })
  })

  it('keeps cities and orgs separate rather than colliding on the same day+SKU', async () => {
    const [org, other] = [await makeOrg(), await makeOrg()]
    await ingestChannelSalesCsv(org, 'firstclub',
      `${HEADER}\n01-08-2026,"FC1","Ragi 1kg","MS","BLR","10","1000"\n01-08-2026,"FC1","Ragi 1kg","MS","HYD","4","400"`, 's')
    await ingestChannelSalesCsv(other, 'firstclub',
      `${HEADER}\n01-08-2026,"FC1","Ragi 1kg","MS","BLR","99","9900"`, 's')
    expect(await totals(org)).toEqual({ rows: 2, units: 14, gmv: 1400 })
    expect(await totals(other)).toEqual({ rows: 1, units: 99, gmv: 9900 })
  })
})
