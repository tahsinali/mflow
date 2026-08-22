import { describe, expect, it } from 'vitest'
import { aggregateFgValue, startOfIstDay, type FgLedgerInput, type FgLotInput, type FgPriceMaster } from './services/fgValueReport'

// FG value report — on-hand value + per-window sealed/dispatched flows at NLC/MRP/Selling, in IST.
// Pure aggregation, so no DB: we feed synthetic lots/ledger with controlled timestamps.

const DAY = 24 * 60 * 60 * 1000
// 2026-06-24T10:00:00Z == 2026-06-24 15:30 IST → IST "today" starts 2026-06-23T18:30:00Z.
const NOW = new Date('2026-06-24T10:00:00Z')

describe('startOfIstDay', () => {
  it('floors to 00:00 IST (18:30 UTC the previous day)', () => {
    expect(startOfIstDay(NOW).toISOString()).toBe('2026-06-23T18:30:00.000Z')
  })
  it('a UTC instant just after IST midnight stays on the same IST day', () => {
    // 2026-06-23T18:31Z is 00:01 IST on the 24th
    expect(startOfIstDay(new Date('2026-06-23T18:31:00Z')).toISOString()).toBe('2026-06-23T18:30:00.000Z')
  })
})

const lots: FgLotInput[] = [
  { lotId: 'L1', clientSku: 'A', productLabel: 'Sharbati 1kg', fallbackMrp: 80, fallbackSell: 60 },
  { lotId: 'L2', clientSku: 'B', productLabel: 'Ragi 1kg', fallbackMrp: 40, fallbackSell: 30 },
]
const prices: Record<string, FgPriceMaster> = {
  A: { nlc: 50, mrp: 85, sellingPrice: 62 }, // master mrp/selling override the lot fallback
  // B: no master → falls back to lot mrp(40)/sell(30); NLC missing
}
const ledger: FgLedgerInput[] = [
  { lotId: 'L1', delta: 100, reason: 'produced', createdAt: new Date(NOW.getTime() - 1 * 60 * 60 * 1000) }, // today
  { lotId: 'L1', delta: -30, reason: 'dispatched', createdAt: new Date(NOW.getTime() - 1 * 60 * 60 * 1000) }, // today
  { lotId: 'L2', delta: 50, reason: 'produced', createdAt: new Date('2026-06-23T10:00:00Z') }, // yesterday (15:30 IST 23rd)
  { lotId: 'L1', delta: 20, reason: 'produced', createdAt: new Date(NOW.getTime() - 95 * DAY) }, // outside last90
]

// Lifetime on-hand (L1: 100-30+20=90, L2: 50) — now computed separately from the windowed ledger rows
// (the DB wrapper sums it via a $group aggregation over the ledger's full history; here we pass it
// straight in, since the 95-day-old L1 row above is deliberately outside the windowed ledger array).
const onHandByLot = { L1: 90, L2: 50 }

const report = aggregateFgValue({ lots, ledger, onHandByLot, prices, now: NOW })
const win = (k: string) => report.windows.find(w => w.key === k)!

describe('on-hand value at three price points', () => {
  it('sums on-hand units across lots (all-time delta)', () => {
    expect(report.onHand.units).toBe(140) // L1 100-30+20=90, L2 50
  })
  it('values on-hand at NLC (master-only; B contributes 0)', () => {
    expect(report.onHand.nlc).toBe(90 * 50) // 4500
  })
  it('values on-hand at MRP (master for A, fallback for B)', () => {
    expect(report.onHand.mrp).toBe(90 * 85 + 50 * 40) // 9650
  })
  it('values on-hand at Selling price', () => {
    expect(report.onHand.selling).toBe(90 * 62 + 50 * 30) // 7080
  })
  it('breaks on-hand down per product, sorted by NLC value desc', () => {
    expect(report.onHandByProduct).toEqual([
      { product: 'Sharbati 1kg', clientSku: 'A', units: 90, nlc: 4500, mrp: 7650, selling: 5580, gstNlc: 225, gstMrp: 382.5, gstSelling: 279 },
      { product: 'Ragi 1kg', clientSku: 'B', units: 50, nlc: 0, mrp: 2000, selling: 1500, gstNlc: 0, gstMrp: 100, gstSelling: 75 },
    ])
  })
  it('adds 5% GST on each basis for on-hand', () => {
    expect(report.onHand.gstNlc).toBeCloseTo(4500 * 0.05) // 225
    expect(report.onHand.gstMrp).toBeCloseTo(9650 * 0.05) // 482.5
    expect(report.onHand.gstSelling).toBeCloseTo(7080 * 0.05) // 354
  })
})

describe('period flows by IST window', () => {
  it('today: sealed = L1 +100, dispatched = L1 -30 (with 5% GST)', () => {
    expect(win('today').sealed).toEqual({ units: 100, nlc: 5000, mrp: 8500, selling: 6200, gstNlc: 250, gstMrp: 425, gstSelling: 310 })
    expect(win('today').dispatched).toEqual({ units: 30, nlc: 1500, mrp: 2550, selling: 1860, gstNlc: 75, gstMrp: 127.5, gstSelling: 93 })
  })
  it('yesterday: sealed = L2 +50 (NLC 0, mrp/sell from fallback, GST on mrp/sell)', () => {
    expect(win('yesterday').sealed).toEqual({ units: 50, nlc: 0, mrp: 2000, selling: 1500, gstNlc: 0, gstMrp: 100, gstSelling: 75 })
    expect(win('yesterday').dispatched.units).toBe(0)
  })
  it('last7: rolls up today + yesterday', () => {
    expect(win('last7').sealed.units).toBe(150)
    expect(win('last7').sealed.mrp).toBe(8500 + 2000)
  })
  it('last90: excludes the 95-day-old produced row', () => {
    expect(win('last90').sealed.units).toBe(150) // not 170
  })
  it('breaks each window down per product for the distribution charts', () => {
    // today sealed: only L1 (SKU A) produced +100
    expect(win('today').sealedByProduct).toEqual([
      { product: 'Sharbati 1kg', clientSku: 'A', units: 100, nlc: 5000, mrp: 8500, selling: 6200, gstNlc: 250, gstMrp: 425, gstSelling: 310 },
    ])
    // today dispatched: L1 -30
    expect(win('today').dispatchedByProduct.map(p => [p.clientSku, p.nlc])).toEqual([['A', 1500]])
    // yesterday sealed: only L2 (SKU B) produced +50
    expect(win('yesterday').sealedByProduct.map(p => [p.clientSku, p.units])).toEqual([['B', 50]])
    // last7 sealed: both products, sorted by NLC desc (A first)
    expect(win('last7').sealedByProduct.map(p => p.clientSku)).toEqual(['A', 'B'])
  })
})

describe('custom range + missing-price flags', () => {
  it('a custom range is inclusive of its end day', () => {
    const r = aggregateFgValue({ lots, ledger, onHandByLot, prices, now: NOW, custom: { from: new Date('2026-06-23T00:00:00Z'), to: new Date('2026-06-24T00:00:00Z') } })
    // 23rd + 24th (IST) → both produced rows for L1 today and L2 yesterday
    expect(r.windows.find(w => w.key === 'custom')!.sealed.units).toBe(150)
  })
  it('flags SKUs missing a price (B missing NLC)', () => {
    expect(report.missingPrices).toEqual([{ clientSku: 'B', productLabel: 'Ragi 1kg', missing: ['nlc'] }])
  })
  it('uses a per-SKU GST rate when set (12% on A) instead of the 5% default', () => {
    const r = aggregateFgValue({ lots, ledger, onHandByLot, prices: { A: { ...prices.A, gstRate: 12 } }, now: NOW })
    expect(r.windows.find(w => w.key === 'today')!.sealed.gstSelling).toBeCloseTo(6200 * 0.12) // 744
  })
})
