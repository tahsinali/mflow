import { describe, expect, it } from 'vitest'
import { readFileSync } from 'fs'
import { join } from 'path'
import { parseChannelSalesCsv } from './services/channelSalesParse'
import {
  computeChannelSalesAnalytics, bucketPeriods, type SaleRowLite,
} from './services/channelSalesAnalytics'

const real = () => parseChannelSalesCsv(
  readFileSync(join(__dirname, 'test/fixtures/firstclub-mtd-full.csv'), 'utf8')).rows as SaleRowLite[]

const row = (d: string, sku: string, name: string, city: string, units: number, gmv: number): SaleRowLite =>
  ({ saleDate: new Date(`${d}T00:00:00.000Z`), channelSku: sku, productName: name, city, units, gmv })

describe('channel sales analytics', () => {
  it('is empty-safe', () => {
    const a = computeChannelSalesAnalytics([])
    expect(a.window).toBeNull()
    expect(a.summary.units).toBe(0)
    expect(a.products).toEqual([])
  })

  it('summarises the real August export', () => {
    const a = computeChannelSalesAnalytics(real())
    expect(a.window).toEqual({ from: '2026-08-01', to: '2026-08-31', days: 31 })
    expect(a.summary.units).toBe(15678)
    expect(a.summary.gmv).toBe(3262882)
    expect(a.summary.channelSkus).toBe(36)
    expect(a.summary.products).toBe(32)      // 36 listings collapse to 32 products
    expect(a.summary.unitsPerDay).toBe(505.74)
    expect(a.daily).toHaveLength(31)
    expect(a.daily.reduce((s, d) => s + d.units, 0)).toBe(15678)
  })

  it('groups the channel\'s re-listings under one product', () => {
    const a = computeChannelSalesAnalytics(real())
    const haldi = a.products.find(p => p.productName.includes('Haldi'))!
    // FirstClub re-listed Haldi 100g under a second FCN mid-life; identical name ⇒ one product.
    expect(haldi.channelSkus).toEqual(['FC250903011962', 'FC260429019668'])
    expect(a.products.filter(p => p.productName.includes('Haldi'))).toHaveLength(1)
  })

  it('each category carries its own week and month totals, reconciling to the category', () => {
    const a = computeChannelSalesAnalytics(real())
    expect(a.categories.length).toBeGreaterThan(1)
    for (const c of a.categories) {
      expect(c.periods.weekly.reduce((t, p) => t + p.units, 0)).toBe(c.units)
      expect(c.periods.monthly.reduce((t, p) => t + p.units, 0)).toBe(c.units)
      // Same calendar buckets as the channel's own chart, so bars line up.
      expect(c.periods.weekly.map(p => p.key)).toEqual(a.periods.weekly.map(p => p.key))
    }
  })

  it('city split reconciles to the total', () => {
    const a = computeChannelSalesAnalytics(real())
    expect(a.cities.map(c => c.city)).toEqual(['BLR', 'HYD'])
    expect(a.cities.reduce((s, c) => s + c.units, 0)).toBe(15678)
  })

  it('shares sum to 1 and rank by units', () => {
    const a = computeChannelSalesAnalytics(real())
    expect(a.products.reduce((s, p) => s + p.unitsShare, 0)).toBeCloseTo(1, 2)
    for (let i = 1; i < a.products.length; i++)
      expect(a.products[i - 1].units).toBeGreaterThanOrEqual(a.products[i].units)
  })

  it('splits each day by city, with an explicit zero for a city that sold nothing that day', () => {
    const a = computeChannelSalesAnalytics([
      row('2026-08-01', 'S1', 'P', 'BLR', 10, 100),
      row('2026-08-01', 'S1', 'P', 'HYD', 4, 40),
      row('2026-08-02', 'S1', 'P', 'BLR', 7, 70),   // HYD silent on the 2nd
    ])
    expect(a.daily[0].byCity).toEqual({ BLR: { units: 10, gmv: 100 }, HYD: { units: 4, gmv: 40 } })
    // Present-and-zero, not absent: an absent key drops a segment from the stacked chart.
    expect(a.daily[1].byCity).toEqual({ BLR: { units: 7, gmv: 70 }, HYD: { units: 0, gmv: 0 } })
    for (const d of a.daily)
      expect(Object.values(d.byCity).reduce((s, c) => s + c.units, 0)).toBe(d.units)
  })

  it('per-city daily splits reconcile to the real export\'s city totals', () => {
    const a = computeChannelSalesAnalytics(real())
    for (const c of a.cities)
      expect(a.daily.reduce((s, d) => s + d.byCity[c.city].units, 0)).toBe(c.units)
  })

  it('counts a silent day as a real zero rather than dropping it from the rate', () => {
    // 3 days of window, sales only on the first and last.
    const a = computeChannelSalesAnalytics([
      row('2026-08-01', 'S1', 'P', 'BLR', 10, 100),
      row('2026-08-03', 'S1', 'P', 'BLR', 20, 200),
    ])
    expect(a.window!.days).toBe(3)
    expect(a.daily.map(d => d.units)).toEqual([10, 0, 20])
    expect(a.summary.unitsPerDay).toBe(10)               // 30/3, NOT 30/2
    expect(a.products[0].activeDays).toBe(2)
    expect(a.products[0].unitsPerActiveDay).toBe(15)     // per ACTIVE day is a different question
  })

  it('compares movers on units/day so an uneven split cannot fake a trend', () => {
    // 5-day window → prior = 2 days, recent = 3 days. Flat 10/day throughout.
    const rows = ['01', '02', '03', '04', '05'].map(d => row(`2026-08-${d}`, 'S1', 'Flat', 'BLR', 10, 100))
    const a = computeChannelSalesAnalytics(rows)
    const flat = [...a.movers.risers, ...a.movers.fallers].find(m => m.productName === 'Flat')
    // Totals differ (20 vs 30) but the RATE is identical, so it must not register as a mover.
    expect(flat).toBeUndefined()
    expect(a.movers.split).toEqual({
      priorFrom: '2026-08-01', priorTo: '2026-08-02',
      recentFrom: '2026-08-03', recentTo: '2026-08-05',
    })
  })

  it('ranks a real decline above a percentage spike on tiny volume', () => {
    const days = ['01', '02', '03', '04', '05', '06']
    const rows: SaleRowLite[] = []
    for (const d of days.slice(0, 3)) rows.push(row(`2026-08-${d}`, 'S1', 'Big', 'BLR', 100, 1000))
    for (const d of days.slice(3)) rows.push(row(`2026-08-${d}`, 'S1', 'Big', 'BLR', 10, 100))
    rows.push(row('2026-08-01', 'S2', 'Tiny', 'BLR', 1, 10))
    for (const d of days.slice(3)) rows.push(row(`2026-08-${d}`, 'S2', 'Tiny', 'BLR', 3, 30))
    const a = computeChannelSalesAnalytics(rows)
    expect(a.movers.fallers[0].productName).toBe('Big')
    expect(a.movers.fallers[0].changePct).toBe(-90)
    // Tiny grew 800% but moved 2 units/day — it may appear, but never ahead of Big's collapse.
    expect(Math.abs(a.movers.fallers[0].recentPerDay - a.movers.fallers[0].priorPerDay))
      .toBeGreaterThan(Math.abs(a.movers.risers[0].recentPerDay - a.movers.risers[0].priorPerDay))
  })

  it('reports a brand-new listing as null growth, not infinite', () => {
    const rows = [
      ...['01', '02', '03', '04'].map(d => row(`2026-08-${d}`, 'S1', 'Old', 'BLR', 5, 50)),
      row('2026-08-04', 'S2', 'New', 'BLR', 50, 500),
    ]
    const a = computeChannelSalesAnalytics(rows)
    expect([...a.movers.risers, ...a.movers.fallers].find(m => m.productName === 'New')).toBeUndefined()
  })

  it('refuses to call a trend on a window too short to have one', () => {
    const a = computeChannelSalesAnalytics([
      row('2026-08-01', 'S1', 'P', 'BLR', 10, 100),
      row('2026-08-02', 'S1', 'P', 'BLR', 90, 900),
    ])
    expect(a.movers.split).toBeNull()
    expect(a.movers.risers).toEqual([])
  })

  it('avgPrice is realised retail per unit', () => {
    const a = computeChannelSalesAnalytics(real())
    const sharbati5 = a.products.find(p => p.productName.includes('MP Sharbati Flour (Fine texture) 5kg'))!
    expect(sharbati5.avgPrice).toBe(645)
    expect(sharbati5.units).toBe(2357)
  })
})


describe('week-over-week and month-over-month', () => {
  const d = (s: string) => new Date(`${s}T00:00:00.000Z`)

  it('buckets the real August export into Monday-start weeks that reconcile to the total', () => {
    const a = computeChannelSalesAnalytics(real())
    const w = a.periods.weekly
    expect(w.reduce((s, p) => s + p.units, 0)).toBe(15678)
    // 1 Aug 2026 is a Saturday, 31 Aug a Monday — so the month touches 6 partial/whole weeks.
    expect(w[0].from).toBe('2026-08-01')
    expect(w[w.length - 1].to).toBe('2026-08-31')
    expect(w[0].complete).toBe(false)              // clipped by the window start
    expect(w[w.length - 1].complete).toBe(false)   // clipped by the window end
    expect(w.some(p => p.complete)).toBe(true)     // the middle weeks are whole
  })

  it('does NOT invent a crash from a partial week — growth is units/day, not totals', () => {
    // A flat 10 units/day across a window whose first "week" is only 2 days.
    // 1 Aug 2026 is a Saturday, so week 1 = Sat+Sun only.
    const rows: SaleRowLite[] = []
    for (let i = 0; i < 16; i++) {
      const day = new Date(d('2026-08-01').getTime() + i * 86400000)
      rows.push({ saleDate: day, channelSku: 'S1', productName: 'Flat', city: 'BLR', units: 10, gmv: 100 })
    }
    const w = bucketPeriods(rows, d('2026-08-01'), d('2026-08-16'), 'week')
    expect(w[0].days).toBe(2)          // Sat + Sun
    expect(w[0].units).toBe(20)
    expect(w[1].days).toBe(7)
    expect(w[1].units).toBe(70)
    // Totals differ 20 vs 70 (+250%), but the RATE is identical — growth must read 0%.
    expect(w[0].perDay).toBe(10)
    expect(w[1].perDay).toBe(10)
    expect(w[1].changePct).toBe(0)
  })

  it('reports a genuine week-on-week decline', () => {
    const rows: SaleRowLite[] = []
    for (let i = 0; i < 14; i++) {
      const day = new Date(d('2026-08-03').getTime() + i * 86400000)   // a Monday
      rows.push({ saleDate: day, channelSku: 'S1', productName: 'P', city: 'BLR', units: i < 7 ? 100 : 40, gmv: 0 })
    }
    const w = bucketPeriods(rows, d('2026-08-03'), d('2026-08-16'), 'week')
    expect(w).toHaveLength(2)
    expect(w.every(p => p.complete)).toBe(true)
    expect(w[1].changePct).toBe(-60)
  })

  it('shows a silent week as a real zero rather than closing the gap', () => {
    const rows: SaleRowLite[] = [
      { saleDate: d('2026-08-03'), channelSku: 'S1', productName: 'P', city: 'BLR', units: 70, gmv: 0 },
      { saleDate: d('2026-08-17'), channelSku: 'S1', productName: 'P', city: 'BLR', units: 70, gmv: 0 },
    ]
    const w = bucketPeriods(rows, d('2026-08-03'), d('2026-08-23'), 'week')
    expect(w).toHaveLength(3)
    expect(w[1].units).toBe(0)
    expect(w[1].changePct).toBe(-100)
    expect(w[2].changePct).toBeNull()   // prior was 0 — "new", not up infinity
  })

  it('gives one month of data a single monthly bucket and no MoM figure', () => {
    const a = computeChannelSalesAnalytics(real())
    expect(a.periods.monthly).toHaveLength(1)
    expect(a.periods.monthly[0]).toMatchObject({ key: '2026-08', label: 'Aug 2026', units: 15678 })
    expect(a.periods.monthly[0].changePct).toBeNull()
    // Every product likewise reports no MoM until a second month exists.
    expect(a.products.every(p => p.momPct === null)).toBe(true)
  })

  it('computes MoM on units/day so a part-month never reads as a collapse', () => {
    const rows: SaleRowLite[] = []
    for (let i = 0; i < 31; i++)   // all of August at 10/day
      rows.push({ saleDate: new Date(d('2026-08-01').getTime() + i * 86400000), channelSku: 'S1', productName: 'P', city: 'BLR', units: 10, gmv: 0 })
    for (let i = 0; i < 5; i++)    // only 5 days of September, same rate
      rows.push({ saleDate: new Date(d('2026-09-01').getTime() + i * 86400000), channelSku: 'S1', productName: 'P', city: 'BLR', units: 10, gmv: 0 })
    const m = bucketPeriods(rows, d('2026-08-01'), d('2026-09-05'), 'month')
    expect(m).toHaveLength(2)
    expect([m[0].units, m[1].units]).toEqual([310, 50])   // totals look like an 84% collapse
    expect(m[1].complete).toBe(false)
    expect(m[1].changePct).toBe(0)                        // the rate is flat, and that is the truth
  })

  it('surfaces per-product WoW once two weeks exist', () => {
    const rows: SaleRowLite[] = []
    for (let i = 0; i < 14; i++) {
      const day = new Date(d('2026-08-03').getTime() + i * 86400000)
      rows.push({ saleDate: day, channelSku: 'A', productName: 'Riser', city: 'BLR', units: i < 7 ? 10 : 20, gmv: 0 })
      rows.push({ saleDate: day, channelSku: 'B', productName: 'Faller', city: 'BLR', units: i < 7 ? 20 : 10, gmv: 0 })
    }
    const a = computeChannelSalesAnalytics(rows)
    const by = Object.fromEntries(a.products.map(p => [p.productName, p]))
    expect(by['Riser'].wowPct).toBe(100)
    expect(by['Faller'].wowPct).toBe(-50)
  })
})


describe('growth status — new vs resumed vs dormant', () => {
  const d = (s: string) => new Date(`${s}T00:00:00.000Z`)
  const r = (day: string, name: string, units: number): SaleRowLite =>
    ({ saleDate: d(day), channelSku: name, productName: name, city: 'BLR', units, gmv: 0 })

  // Window 3 Aug (Mon) - 16 Aug: exactly two whole weeks, so "latest" = 10-16 Aug.
  const base = (extra: SaleRowLite[]) => computeChannelSalesAnalytics([
    // An anchor product selling every day, so the window is always the same two weeks.
    ...Array.from({ length: 14 }, (_, i) =>
      r(`2026-08-${String(3 + i).padStart(2, '0')}`, 'Anchor', 5)),
    ...extra,
  ])
  const statusOf = (a: any, name: string) => {
    const p = a.products.find((x: any) => x.productName === name)
    return { wowPct: p.wowPct, wowStatus: p.wowStatus }
  }

  it('a real change still reports a percentage', () => {
    const a = base([r('2026-08-04', 'P', 10), r('2026-08-11', 'P', 20)])
    expect(statusOf(a, 'P')).toEqual({ wowPct: 100, wowStatus: 'change' })
  })

  it('first-ever sale in the latest period is NEW, not a missing number', () => {
    const a = base([r('2026-08-12', 'P', 30)])
    expect(statusOf(a, 'P')).toEqual({ wowPct: null, wowStatus: 'new' })
  })

  it('sold earlier, silent, now selling again is RESUMED — not new', () => {
    // Sold in week 1, nothing in the prior week... here prior IS week 1, so use a 3-week window.
    const rows = [
      ...Array.from({ length: 21 }, (_, i) =>
        r(`2026-08-${String(3 + i).padStart(2, '0')}`, 'Anchor', 5)),
      r('2026-08-04', 'P', 10),   // week 1
      r('2026-08-18', 'P', 10),   // week 3 — week 2 (the prior period) is empty
    ]
    const a = computeChannelSalesAnalytics(rows)
    expect(statusOf(a, 'P')).toEqual({ wowPct: null, wowStatus: 'resumed' })
  })

  it('nothing in either period is DORMANT', () => {
    const a = base([r('2026-08-04', 'P', 10)])   // sold only in week 1
    // Week 1 -> week 2 is a real -100%; the DORMANT case needs both periods empty.
    expect(statusOf(a, 'P')).toEqual({ wowPct: -100, wowStatus: 'change' })

    const rows = [
      ...Array.from({ length: 21 }, (_, i) =>
        r(`2026-08-${String(3 + i).padStart(2, '0')}`, 'Anchor', 5)),
      r('2026-08-04', 'P', 10),   // week 1 only; weeks 2 and 3 both empty
    ]
    expect(statusOf(computeChannelSalesAnalytics(rows), 'P')).toEqual({ wowPct: null, wowStatus: 'dormant' })
  })

  it('the real August export marks long-dead products dormant, not blank', () => {
    const a = computeChannelSalesAnalytics(real())
    const ww = a.products.find(p => p.productName.includes('Whole Wheat Atta 1kg'))!
    // Last sold 11 Aug; the final weeks of August are empty.
    expect(ww.wowPct).toBeNull()
    expect(ww.wowStatus).toBe('dormant')
  })
})

// WoW/MoM answer "the latest week/month vs the one before" — a fact about the channel. They used to
// be bucketed inside the date filter, so the SAME product reported a different MoM for every range
// the reader picked. The in-range trend is the column that is allowed to move with the filter.
describe('growth is anchored on all history, trend on the window', () => {
  const r = (day: string, name: string, units: number): SaleRowLite =>
    row(day, `sku-${name}`, name, 'BLR', units, units * 100)

  // 8 aligned weeks: Mon 6 Jul – Sun 30 Aug. P runs at 10/day and doubles for the final week, so
  // the latest week is exactly +100% on the one before, whatever window the reader picks.
  const allRows: SaleRowLite[] = []
  for (let i = 0; i < 56; i++) {
    const d = new Date(Date.UTC(2026, 6, 6) + i * 86400000).toISOString().slice(0, 10)
    allRows.push(r(d, 'Anchor', 10))
    allRows.push(r(d, 'P', i >= 49 ? 20 : 10))
  }
  const wowOf = (a: ReturnType<typeof computeChannelSalesAnalytics>) =>
    a.products.find(p => p.productName === 'P')!.wowPct

  it('reports the same WoW whether the window is all history or a slice of it', () => {
    const full = computeChannelSalesAnalytics(allRows, allRows)
    // A narrow window that does not even contain the latest week.
    const early = allRows.filter(x => x.saleDate <= new Date('2026-07-26T00:00:00.000Z'))
    const sliced = computeChannelSalesAnalytics(early, allRows)
    expect(wowOf(full)).toBe(100)
    expect(wowOf(sliced)).toBe(100)
  })

  it('change since start = the window\'s last 28 days against its first 28, as plain totals', () => {
    const rows: SaleRowLite[] = []
    for (let i = 0; i < 56; i++) {
      const d = new Date(Date.UTC(2026, 5, 1) + i * 86400000).toISOString().slice(0, 10)
      rows.push(r(d, 'Q', i < 28 ? 10 : 15))
    }
    const a = computeChannelSalesAnalytics(rows, rows)
    const p = a.products.find(x => x.productName === 'Q')!
    expect(a.edgeWindows).toEqual({ first: { from: '2026-06-01', to: '2026-06-28' }, last: { from: '2026-06-29', to: '2026-07-26' } })
    expect(p.edgeTotals).toMatchObject({ firstUnits: 280, lastUnits: 420 })
    expect(p.sinceStartPct).toBe(50)
  })

  it('recent 7 / 30 days are plain totals counted back from the newest day held', () => {
    const rows: SaleRowLite[] = []
    for (let i = 0; i < 40; i++) {
      const d = new Date(Date.UTC(2026, 5, 1) + i * 86400000).toISOString().slice(0, 10)
      rows.push(r(d, 'Q', i + 1))          // day n sells n units
    }
    const a = computeChannelSalesAnalytics(rows, rows)
    const p = a.products.find(x => x.productName === 'Q')!
    expect(a.recentWindows).toEqual({ d7: { from: '2026-07-04', to: '2026-07-10' }, d30: { from: '2026-06-11', to: '2026-07-10' } })
    expect(p.recent.units7).toBe(34 + 35 + 36 + 37 + 38 + 39 + 40)
    expect(p.recent.units30).toBe(Array.from({ length: 30 }, (_, i) => 11 + i).reduce((x, y) => x + y, 0))
    const c = a.categories[0]
    expect(c.recent.units7).toBe(p.recent.units7)
    // The scope's own recent totals are the share denominator, and the city split adds up.
    expect(a.recentTotals.units30).toBe(p.recent.units30)
    expect(p.recent.cities30.reduce((t, x) => t + x.units, 0)).toBe(p.recent.units30)
  })

  it('ignores the middle — a spike between the two 4-week stretches does not move it', () => {
    const rows: SaleRowLite[] = []
    for (let i = 0; i < 70; i++) {
      const d = new Date(Date.UTC(2026, 5, 1) + i * 86400000).toISOString().slice(0, 10)
      rows.push(r(d, 'Q', i >= 28 && i < 42 ? 100 : 10))
    }
    const p = computeChannelSalesAnalytics(rows, rows).products.find(x => x.productName === 'Q')!
    expect(p.sinceStartPct).toBe(0)
  })

  it('is null, not zero, when the window is under 56 days — the two stretches would overlap', () => {
    const win = allRows.filter(x => x.saleDate >= new Date('2026-08-24T00:00:00.000Z'))
    const a = computeChannelSalesAnalytics(win, allRows)
    expect(a.edgeWindows).toBeNull()
    expect(a.products.every(p => p.sinceStartPct === null && p.edgeTotals === null)).toBe(true)
  })

  it('a product that stopped reads -100%; one launched since the start has no figure', () => {
    const rows: SaleRowLite[] = []
    for (let i = 0; i < 56; i++) {
      const d = new Date(Date.UTC(2026, 5, 1) + i * 86400000).toISOString().slice(0, 10)
      if (i < 28) rows.push(r(d, 'Gone', 10))
      if (i >= 28) rows.push(r(d, 'New', 10))
    }
    const a = computeChannelSalesAnalytics(rows, rows)
    expect(a.products.find(p => p.productName === 'Gone')!.sinceStartPct).toBe(-100)
    expect(a.products.find(p => p.productName === 'New')!.sinceStartPct).toBeNull()
  })
})

describe('weekly series behind the sparkline', () => {
  const r = (day: string, name: string, units: number): SaleRowLite =>
    row(day, `sku-${name}`, name, 'BLR', units, units * 100)

  it('every product is bucketed across the SAME weeks as the window', () => {
    // A sells all four weeks, B only in the first. B must still have four points, ending at zero —
    // a shorter line would draw "stopped selling" as "no data".
    const rows: SaleRowLite[] = []
    for (let i = 0; i < 28; i++) {
      const d = new Date(Date.UTC(2026, 7, 3) + i * 86400000).toISOString().slice(0, 10)
      rows.push(r(d, 'A', 10))
      if (i < 7) rows.push(r(d, 'B', 5))
    }
    const a = computeChannelSalesAnalytics(rows, rows)
    expect(a.weekLabels).toHaveLength(4)
    const A = a.products.find(p => p.productName === 'A')!
    const B = a.products.find(p => p.productName === 'B')!
    expect(A.weeklyPerDay).toEqual([10, 10, 10, 10])
    expect(B.weeklyPerDay).toEqual([5, 0, 0, 0])
    expect(B.weeklyPerDay).toHaveLength(a.weekLabels.length)
  })

})

describe('category rollups', () => {
  const r = (day: string, name: string, units: number, gmv: number): SaleRowLite =>
    row(day, `sku-${name}`, name, 'BLR', units, gmv)

  const rows: SaleRowLite[] = []
  for (let i = 0; i < 28; i++) {
    const d = new Date(Date.UTC(2026, 7, 3) + i * 86400000).toISOString().slice(0, 10)
    rows.push(r(d, 'Mill Story Premium Sharbati Freshly Milled Flour 1 kg', 10, 1290))
    rows.push(r(d, 'Mill Story Stone Grounded Haldi 100g', 20, 1380))
  }
  const a = computeChannelSalesAnalytics(rows, rows)

  it('rolls products up by category, with both shares', () => {
    expect(a.categories.map(c => c.category)).toEqual(['Spices', 'Wheat flours'])
    const [spice, wheat] = a.categories
    // Two thirds of the UNITS are spice; less than a third of the VALUE. That gap is the whole
    // reason both shares are reported, so pin it.
    expect(spice.unitsShare).toBeCloseTo(2 / 3, 3)
    expect(spice.gmvShare).toBeCloseTo(1380 / (1290 + 1380), 3)
    expect(spice.avgPrice).toBe(69)
    expect(wheat.avgPrice).toBe(129)
    expect(a.categories.reduce((s, c) => s + c.units, 0)).toBe(a.summary.units)
    expect(Math.round(a.categories.reduce((s, c) => s + c.gmv, 0))).toBe(Math.round(a.summary.gmv))
  })

  it('reports in a fixed order, not by size, so the table does not reshuffle', () => {
    // CATEGORY_ORDER decides, not size: Spices leads here AND would lead with the sizes reversed.
    expect(a.categories.map(c => c.category)).toEqual(['Spices', 'Wheat flours'])
  })

  it('carries the same growth measures as a product row', () => {
    for (const c of a.categories) {
      expect(c.weeklyPerDay).toHaveLength(a.weekLabels.length)
      expect(c.unitsPerDay).toBeGreaterThan(0)
      expect(['change', 'new', 'resumed', 'dormant']).toContain(c.wowStatus)
    }
  })
})

describe('weeks clipped by the window edge', () => {
  const r = (day: string, units: number): SaleRowLite =>
    row(day, 'sku-P', 'P', 'BLR', units, units * 100)

  it('are excluded from the series, so a 2-day sliver cannot set the trend', () => {
    // Sat 1 Aug – Sun 2 Aug is a 2-day week running at 4x rate (the month-start spike), then four
    // full weeks at a flat 10/day. Included, the fit reads a collapse that never happened.
    const rows: SaleRowLite[] = [r('2026-08-01', 40), r('2026-08-02', 40)]
    for (let i = 0; i < 28; i++) {
      rows.push(r(new Date(Date.UTC(2026, 7, 3) + i * 86400000).toISOString().slice(0, 10), 10))
    }
    const a = computeChannelSalesAnalytics(rows, rows)
    const p = a.products[0]
    expect(a.weekLabels).toHaveLength(4)          // the 2-day bucket is dropped
    expect(p.weeklyPerDay).toEqual([10, 10, 10, 10])
  })
})

// One month of data used to make every product report "dormant" month-on-month, which reads as "it
// stopped selling" when it means "we have not been here two months". That is a fact about our
// record, not about the product, and it now has its own state.
describe('not enough history is NOT dormancy', () => {
  const r = (day: string, units: number): SaleRowLite =>
    row(day, 'sku-P', 'P', 'BLR', units, units * 100)

  it('a single calendar month reports no_prior for MoM, but still a real WoW', () => {
    const rows: SaleRowLite[] = []
    for (let i = 0; i < 28; i++) {
      rows.push(r(new Date(Date.UTC(2026, 7, 3) + i * 86400000).toISOString().slice(0, 10), 10))
    }
    const a = computeChannelSalesAnalytics(rows, rows)
    const p = a.products[0]
    expect(p.momStatus).toBe('no_prior')
    expect(p.momPct).toBeNull()
    expect(p.wowStatus).toBe('change')      // four weeks IS enough for week-on-week
    expect(a.categories.every(c => c.momStatus === 'no_prior')).toBe(true)
  })

  it('two months apart still reports dormancy where a product really stopped', () => {
    const rows: SaleRowLite[] = []
    for (let i = 0; i < 60; i++) {
      const d = new Date(Date.UTC(2026, 6, 1) + i * 86400000).toISOString().slice(0, 10)
      rows.push(row(d, 'sku-A', 'Anchor', 'BLR', 10, 1000))
      if (i < 20) rows.push(r(d, 10))       // P sells in July only
    }
    const a = computeChannelSalesAnalytics(rows, rows)
    const p = a.products.find(x => x.productName === 'P')!
    expect(p.momStatus).toBe('change')      // July -> August is a real -100%
    expect(p.momPct).toBe(-100)
  })
})

// The page's Units/GMV toggle switches WoW/MoM/Trend and the sparkline too, so the analytics has to
// carry BOTH rates. The point of keeping them separate is that they genuinely disagree: a price
// change moves GMV without moving a single pack.
describe('growth on GMV/day, alongside growth on units/day', () => {
  const d = (s: string) => new Date(`${s}T00:00:00.000Z`)

  it('reads a pure price rise as GMV growth and as ZERO units growth', () => {
    // Two whole weeks, 10 packs/day throughout. Week 1 at ₹100, week 2 at ₹120.
    const rows: SaleRowLite[] = []
    for (let i = 0; i < 14; i++) {
      const day = new Date(d('2026-08-03').getTime() + i * 86400000)   // a Monday
      rows.push({
        saleDate: day, channelSku: 'S1', productName: 'Priced', city: 'BLR',
        units: 10, gmv: 10 * (i < 7 ? 100 : 120),
      })
    }
    const w = bucketPeriods(rows, d('2026-08-03'), d('2026-08-16'), 'week')
    expect(w[1].changePct).toBe(0)          // volume never moved
    expect(w[1].gmvChangePct).toBe(20)      // the shelf price did

    const a = computeChannelSalesAnalytics(rows)
    const p = a.products[0]
    expect(p.wowPct).toBe(0)
    expect(p.gmvWowPct).toBe(20)
    // Status is a fact about selling at all, so it is shared, not duplicated per measure.
    expect(p.wowStatus).toBe('change')
  })

  it('gives the sparkline and the category rollup the same GMV twins', () => {
    // Week 1: 10/day at ₹100. Week 2: 20/day at ₹100 — both measures should double.
    const rows: SaleRowLite[] = []
    for (let i = 0; i < 14; i++) {
      const day = new Date(d('2026-08-03').getTime() + i * 86400000)
      const units = i < 7 ? 10 : 20
      rows.push({ saleDate: day, channelSku: 'S1', productName: 'Ragi Flour 1kg', city: 'BLR', units, gmv: units * 100 })
    }
    const a = computeChannelSalesAnalytics(rows)
    const p = a.products[0]
    expect(p.weeklyPerDay).toEqual([10, 20])
    expect(p.weeklyGmvPerDay).toEqual([1000, 2000])
    expect(p.gmvWowPct).toBe(100)
    expect(p.gmvSinceStartPct).toBe(p.sinceStartPct)   // same shape, different unit

    const c = a.categories[0]
    expect(c.weeklyGmvPerDay).toEqual([1000, 2000])
    expect(c.gmvWowPct).toBe(100)
    expect(c.gmvPerDay).toBe(c.unitsPerDay * 100)
  })
})

// Blinkit loads daily, so most mornings its newest week is only a few days old.
describe('WoW skips a week too short to compare', () => {
  const r = (d: string, productName: string, units: number): SaleRowLite =>
    ({ saleDate: new Date(`${d}T00:00:00.000Z`), channelSku: productName, productName, city: 'BENGALURU', units, gmv: units * 100 })
  // Weeks of 7 and 14 Dec 2026 (Mondays), then 21-22 Dec only.
  const base = [r('2026-12-07', 'A', 10), r('2026-12-16', 'A', 5), r('2026-12-20', 'B', 1), r('2026-12-22', 'C', 1)]
  const at = (rows: SaleRowLite[], n: string) => computeChannelSalesAnalytics(rows).products.find(p => p.productName === n)!

  it('compares the last week of 4+ days, and says which', () => {
    const a = computeChannelSalesAnalytics(base)
    expect(a.wowWeek).toEqual({ from: '2026-12-14', to: '2026-12-20' })
    expect(at(base, 'A').wowPct).toBeCloseTo(-50, 0)
    expect(at(base, 'C').wowStatus).toBe('new')   // sold only in the skipped days: new, not dormant
  })

  it('uses the newest week once it has 4 days', () => {
    const rows = [...base, r('2026-12-24', 'B', 3)]
    expect(computeChannelSalesAnalytics(rows).wowWeek).toEqual({ from: '2026-12-21', to: '2026-12-24' })
    expect(at(rows, 'A').wowPct).toBe(-100)
  })
})
