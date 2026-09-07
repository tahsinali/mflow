import { describe, expect, it } from 'vitest'
import { readFileSync } from 'fs'
import { join } from 'path'
import { parseChannelSalesCsv } from './services/channelSalesParse'
import { computeChannelSalesAnalytics, type SaleRowLite } from './services/channelSalesAnalytics'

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
