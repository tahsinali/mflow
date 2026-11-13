import { beforeAll, describe, expect, it } from 'vitest'
import { readFileSync } from 'fs'
import { join } from 'path'
import { connectDB } from './db'
import { as, makeOrg } from './test/http'
import { parseChannelSalesCsv } from './services/channelSalesParse'
import { computeChannelSalesAnalytics, type SaleRowLite } from './services/channelSalesAnalytics'
import { buildInsightFacts, computeCycles, packSizeOf, templateInsights } from './services/channelSalesInsights'
import { categoryOf } from './services/channelSalesCategories'

const real = () => parseChannelSalesCsv(
  readFileSync(join(__dirname, 'test/fixtures/firstclub-mtd-full.csv'), 'utf8')).rows as SaleRowLite[]
const mgr = (org: string) => ({ roles: ['plant_manager'], orgId: org })
const ops = (org: string) => ({ roles: ['ops_manager'], orgId: org })
const row = (d: string, units: number): SaleRowLite =>
  ({ saleDate: new Date(`${d}T00:00:00.000Z`), channelSku: 'S1', productName: 'P', city: 'BLR', units, gmv: units * 10 })

describe('channel sales insight facts', () => {
  it('builds facts from the real export without inventing anything', () => {
    const rows = real()
    const f = buildInsightFacts(computeChannelSalesAnalytics(rows), rows, '')!
    expect(f.totals.units).toBe(15678)
    expect(f.totals.gmv).toBe(3262882)
    expect(f.products).toBe(32)
    expect(f.top[0].units).toBe(2357)
    // Shares are percentages of the same total the page shows.
    expect(f.cities.reduce((s, c) => s + c.units, 0)).toBe(15678)
    // One month ⇒ no MoM. Must be null, never 0.
    expect(f.growth.momPct).toBeNull()
  })

  it('names the periods behind every growth figure, so opposite-looking changes can be read', () => {
    const rows: SaleRowLite[] = []
    for (let d = 1; d <= 30; d++) rows.push(row(`2026-09-${String(d).padStart(2, '0')}`, 60))
    for (let d = 1; d <= 25; d++) rows.push(row(`2026-10-${String(d).padStart(2, '0')}`, d <= 10 ? 100 : 50))
    const win = rows.filter(r => r.saleDate >= new Date('2026-09-26T00:00:00.000Z'))
    const f = buildInsightFacts(computeChannelSalesAnalytics(win, rows), win, '')!
    expect(f.comparing.momAllTime).toBe('Oct 2026 so far (1 Oct – 25 Oct) vs Sep 2026, per day')
    expect(f.comparing.risersFallers).toMatch(/^\d+ Oct – 25 Oct vs 26 Sep – \d+ Oct, per day$/)
    expect(f.comparing.sinceStart).toBeNull()      // a 30-day window has no separate first and last 4 weeks
    expect(f.comparing.wowAllTime).toMatch(/ vs .*, per day$/)
  })

  it('flags relisted products and products that stopped selling', () => {
    const rows = real()
    const f = buildInsightFacts(computeChannelSalesAnalytics(rows), rows, '')!
    expect(f.relisted.some(r => r.name.includes('Haldi') && r.listings === 2)).toBe(true)
    // Whole Wheat 1kg last sold 11 Aug, well before the 31 Aug window end.
    expect(f.noSaleIn14Days.some(d => d.name.includes('Whole Wheat Atta 1kg'))).toBe(true)
  })

  it('sends the FULL count alongside every truncated list', () => {
    const rows = real()
    const f = buildInsightFacts(computeChannelSalesAnalytics(rows), rows, '')!
    // The lists are capped at 5, so the totals are what the model must quote. Without these it
    // reported the slice length as the total ("five products were relisted").
    expect(f.relisted.length).toBeLessThanOrEqual(5)
    expect(f.noSaleIn14Days.length).toBeLessThanOrEqual(5)
    expect(f.relistedTotal).toBe(4)      // Haldi, Coriander, Whole Wheat, Sharbati (Fine)
    expect(f.noSaleIn14DaysTotal).toBeGreaterThanOrEqual(f.noSaleIn14Days.length)
    // The note's counts come from the same statuses the table's chips use, so the two agree.
    expect(f.statusCounts.dormantThisWeek).toBeGreaterThan(0)
  })

  it('detects a weekend cycle and reports it as an index against the average day', () => {
    // 8 weeks: weekends at 200/day, weekdays at 100/day.
    const rows: SaleRowLite[] = []
    for (let i = 0; i < 56; i++) {
      const d = new Date(Date.UTC(2026, 5, 1) + i * 86400000)
      const weekend = [0, 6].includes(d.getUTCDay())
      rows.push({ saleDate: d, channelSku: 'S1', productName: 'P', city: 'BLR', units: weekend ? 200 : 100, gmv: 0 })
    }
    const c = computeCycles(rows)
    expect(c.weekendIndex).toBeGreaterThan(c.weekdayIndex!)
    expect(c.weekendIndex).toBeGreaterThan(130)
  })

  it('refuses a cycle read on too little data rather than guessing', () => {
    const c = computeCycles([row('2026-08-01', 10), row('2026-08-02', 20)])
    expect(c.weekendIndex).toBeNull()
    expect(c.monthStart).toBeNull()
    expect(c.completeMonths).toEqual([])
  })

  it('computes day-of-month blocks only from COMPLETE months', () => {
    const rows: SaleRowLite[] = []
    // Full June at 100/day, but days 1-3 at 200/day.
    for (let d = 1; d <= 30; d++) rows.push(row(`2026-06-${String(d).padStart(2, '0')}`, d <= 3 ? 200 : 100))
    // A stub of July that must NOT contribute (it would be all month-start days).
    for (let d = 1; d <= 3; d++) rows.push(row(`2026-07-${String(d).padStart(2, '0')}`, 999))
    const c = computeCycles(rows)
    expect(c.completeMonths).toEqual(['2026-06'])
    expect(c.monthStart).toBeGreaterThan(150)
    expect(c.monthMid).toBeLessThan(105)
  })

  it('categorises without letting "Chilla Mix" fall into chilli', () => {
    expect(categoryOf('Mill Story Stone Grounded Kashmiri Chili 100g')).toBe('Spices')
    // 2026-11-13 recategorisation: thekua is a snack, masala blends are spices, sattu DRINKS are premixes
    // (not flours, not spices), multigrain is a wheat flour — matching the Profit Contribution page.
    expect(categoryOf('Mill Story Gud Thekua 250 g')).toBe('Snacks (small)')
    expect(categoryOf('Mill Story Chole Masala 100 g')).toBe('Spices')
    expect(categoryOf('Mill Story Pure Guntur Chilly Powder 100g')).toBe('Spices')
    expect(categoryOf('Mill Story Coffee Hazlenut Sattu drink mix 200 g')).toBe('Drink premixes (small)')
    expect(categoryOf('Mill Story Masala Flavoured Sattu Premix 200 g')).toBe('Drink premixes (small)')
    expect(categoryOf('Mill Story Cold Pressed Mustard Oil 1 ltr')).toBe('Other')
    expect(categoryOf('Mill Story Chilla Mix (Sprouted Green Moong)')).toBe('Breakfast (pancakes and chilla)')
    expect(categoryOf('Mill Story Stone Grounded MP Sharbati Flour (Fine texture) 5kg')).toBe('Wheat flours')
    expect(categoryOf('Mill Story Stone Grounded Ragi Flour 1kg')).toBe('Non-wheat flours')
    expect(categoryOf('Something Unmapped')).toBe('Other')
    // Ordering decisions, each of which a re-ordering of the rules would silently break.
    expect(categoryOf('Mill Story Slow Milled Khapli atta 400 g')).toBe('Wheat flours')
    expect(categoryOf('Mill Story Stone Grounded Sattu')).toBe('Non-wheat flours')
    expect(categoryOf('Mill Story Stoneground Pure Besan 500 g')).toBe('Non-wheat flours')
    expect(categoryOf('Mill Story Stone Grounded Rajgira Atta (Amaranth) 500g')).toBe('Non-wheat flours')
    expect(categoryOf('Mill Story Stone Grounded Kuttu Atta 500g')).toBe('Non-wheat flours')
    expect(categoryOf('Mill Story Handpicked Makhana 100g')).toBe('Snacks (small)')
    expect(categoryOf('Mill Story Sabudana 500g')).toBe('Other')
    // A buckwheat PANCAKE mix is a mix, not a vrat flour — the mixes rule runs first.
    expect(categoryOf('Mill Story High Protein Pancake Mix - Chocolate Buckwheat 120 g')).toBe('Breakfast (pancakes and chilla)')
    // Thalipeeth reports as a flour, and the listing's own spelling is "Thallipeet".
    expect(categoryOf('Mill Story Stone Grounded Thallipeet Mix 500g')).toBe('Non-wheat flours')
    expect(categoryOf('Mill Story Stone Grounded Multigrain Flour with Soyabean Flour 1kg')).toBe('Wheat flours')
    expect(categoryOf('Mill Story 2x Protein flour, Stone Grounded 1kg')).toBe('Wheat flours')
  })

  it('reads pack size off the label and gives up rather than guessing', () => {
    expect(packSizeOf('… Flour 5kg')).toBe('5kg')
    expect(packSizeOf('… Pancake Mix - Banana Millets 120 g')).toBe('120g')
    expect(packSizeOf('Mill Story Chilla Mix (Sprouted Green Moong)')).toBeNull()
  })

  it('computes category totals server-side so the model never sums shares itself', () => {
    const rows = real()
    const a = computeChannelSalesAnalytics(rows)
    const f = buildInsightFacts(a, rows, '')!
    // Every unit is accounted for exactly once across categories.
    expect(f.categories.reduce((s, c) => s + c.units, 0)).toBe(a.summary.units)
    expect(Math.round(f.categories.reduce((s, c) => s + c.unitsSharePct, 0))).toBe(100)
    const spice = f.categories.find(c => c.category === 'Spices')!
    expect(spice.units).toBeGreaterThan(0)
    // Pack sizes only cover the labels that carry one, so they need NOT total 100%.
    expect(f.packSizes.reduce((s, p) => s + p.units, 0)).toBeLessThanOrEqual(a.summary.units)
    expect(f.packSizes.some(p => p.size === '5kg')).toBe(true)
  })

  it('the template fallback states only facts it was given, and never calls GMV revenue', () => {
    const rows = real()
    const f = buildInsightFacts(computeChannelSalesAnalytics(rows), rows, '')!
    const t = templateInsights(f)
    expect(t).toContain('15,678')
    expect(t).toMatch(/GMV|retail/)
    expect(t.toLowerCase()).not.toMatch(/revenue|earnings|turnover/)
  })
})

describe('channel sales insight routes', () => {
  beforeAll(async () => { await connectDB() })

  it('GET reports nothing cached, POST generates, GET then returns it', async () => {
    const org = await makeOrg()
    await as(mgr(org)).post('/api/channel-sales/upload')
      .send({ csv: readFileSync(join(__dirname, 'test/fixtures/firstclub-mtd-full.csv'), 'utf8'), filename: 'f.csv' })

    const before = await as(mgr(org)).get('/api/channel-sales/insights')
    expect(before.status).toBe(200)
    expect(before.body).toMatchObject({ text: '', stale: true, empty: false })

    const gen = await as(mgr(org)).post('/api/channel-sales/insights').send({})
    expect(gen.status).toBe(200)
    expect(gen.body.text.length).toBeGreaterThan(20)
    expect(gen.body.stale).toBe(false)

    const after = await as(mgr(org)).get('/api/channel-sales/insights')
    expect(after.body.text).toBe(gen.body.text)
    expect(after.body.stale).toBe(false)
  })

  it('marks the insight stale once new data lands', async () => {
    const org = await makeOrg()
    const csv = readFileSync(join(__dirname, 'test/fixtures/firstclub-mtd-partial.csv'), 'utf8')
    await as(mgr(org)).post('/api/channel-sales/upload').send({ csv, filename: 'p.csv' })
    await as(mgr(org)).post('/api/channel-sales/insights').send({})
    expect((await as(mgr(org)).get('/api/channel-sales/insights')).body.stale).toBe(false)

    // Ingesting the fuller report changes the numbers the text was written from.
    await as(mgr(org)).post('/api/channel-sales/upload')
      .send({ csv: readFileSync(join(__dirname, 'test/fixtures/firstclub-mtd-full.csv'), 'utf8'), filename: 'f.csv' })
    expect((await as(mgr(org)).get('/api/channel-sales/insights')).body.stale).toBe(true)
  })

  it('reports empty rather than erroring when the org has no data', async () => {
    const org = await makeOrg()
    const r = await as(mgr(org)).get('/api/channel-sales/insights')
    expect(r.status).toBe(200)
    expect(r.body.empty).toBe(true)
    expect((await as(mgr(org)).post('/api/channel-sales/insights').send({})).status).toBe(400)
  })

  it('is plant_manager only', async () => {
    const org = await makeOrg()
    expect((await as(ops(org)).get('/api/channel-sales/insights')).status).toBe(403)
    expect((await as(ops(org)).post('/api/channel-sales/insights').send({})).status).toBe(403)
  })
})
