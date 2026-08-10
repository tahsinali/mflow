import { test, expect } from 'vitest'
import { aggregateMillingDemand, type MillOrderLine, type MillAggInput } from './services/millingDemand'

// Pure-aggregator tests for the Milling Planner engine. No DB: we feed resolved order lines (variety +
// flour kg + dates) and assert the per-variety campaign math — pool netting, proposed = max(0,
// demand−pool), urgency by last-millable day, the must-mill-today floor, and at-risk detection.

const TODAY = '2026-08-10'

function line(over: Partial<MillOrderLine>): MillOrderLine {
  return {
    poNumber: 'PO-1', clientName: 'Acme', clientSku: 'SKU-1',
    variety: 'ragi', flourKg: 100, dueDate: '2026-08-13',
    lastMillableDay: '2026-08-12', fromBlend: false, ...over,
  }
}

function agg(lines: MillOrderLine[], over: Partial<MillAggInput> = {}) {
  return aggregateMillingDemand({
    today: TODAY, horizonDays: 5, lines,
    poolByVariety: {}, producedTodayByVariety: {}, committedByVariety: {}, norm7ByVariety: {},
    trend: { todayKg: 0, yesterdayKg: 0, avg7Kg: 0 },
    ...over,
  })
}

test('proposed = demand − pool, floored at zero', () => {
  const r = agg([line({ flourKg: 300 })], { poolByVariety: { ragi: 100 } })
  const c = r.campaigns[0]
  expect(c.demandKg).toBe(300)
  expect(c.poolKg).toBe(100)
  expect(c.proposedKg).toBe(200)
})

test('pool larger than demand → proposed zero, never negative', () => {
  const r = agg([line({ flourKg: 120 })], { poolByVariety: { ragi: 500 } })
  expect(r.campaigns[0].proposedKg).toBe(0)
})

test('demand sums across multiple orders of the same variety', () => {
  const r = agg([
    line({ poNumber: 'PO-1', flourKg: 300 }),
    line({ poNumber: 'PO-2', clientSku: 'SKU-2', flourKg: 180 }),
  ])
  expect(r.campaigns[0].demandKg).toBe(480)
  expect(r.campaigns[0].drivers).toHaveLength(2)
})

test('blend contributions to the same variety fold into one campaign, drivers deduped per (po,sku)', () => {
  // a milled Ragi order + the Ragi slice of a blend order on the same PO/SKU pair should merge
  const r = agg([
    line({ poNumber: 'PO-9', clientSku: 'MULTI', flourKg: 120, fromBlend: true }),
    line({ poNumber: 'PO-9', clientSku: 'MULTI', flourKg: 40, fromBlend: true, variety: 'ragi' }),
  ])
  const c = r.campaigns[0]
  expect(c.variety).toBe('ragi')
  expect(c.demandKg).toBe(160)
  expect(c.drivers).toHaveLength(1)
  expect(c.drivers[0].flourKg).toBe(160)
  expect(c.drivers[0].fromBlend).toBe(true)
})

test('urgency: slipping when last-millable day is already past', () => {
  const r = agg([line({ lastMillableDay: '2026-08-09' })])
  expect(r.campaigns[0].urgency).toBe('slipping')
})

test('urgency: run_now (today/tomorrow), on_track (2-3d), queue (>3d)', () => {
  expect(agg([line({ lastMillableDay: '2026-08-10' })]).campaigns[0].urgency).toBe('run_now')
  expect(agg([line({ lastMillableDay: '2026-08-11' })]).campaigns[0].urgency).toBe('run_now')
  expect(agg([line({ lastMillableDay: '2026-08-13' })]).campaigns[0].urgency).toBe('on_track')
  expect(agg([line({ lastMillableDay: '2026-08-16' })]).campaigns[0].urgency).toBe('queue')
})

test('floor = flour due today, netted by pool; future-due demand is not in the floor', () => {
  const r = agg([
    line({ poNumber: 'A', flourKg: 250, lastMillableDay: '2026-08-10' }), // due today
    line({ poNumber: 'B', clientSku: 'SKU-2', flourKg: 400, lastMillableDay: '2026-08-14' }), // future
  ], { poolByVariety: { ragi: 100 } })
  const c = r.campaigns[0]
  expect(c.floorKg).toBe(150)      // 250 due today − 100 pool
  expect(c.proposedKg).toBe(550)   // (250 + 400) − 100 pool
})

test('at-risk lists orders whose last-millable day has passed', () => {
  const r = agg([
    line({ poNumber: 'LATE', flourKg: 120, lastMillableDay: '2026-08-09' }),
    line({ poNumber: 'OK', clientSku: 'SKU-2', flourKg: 200, lastMillableDay: '2026-08-12' }),
  ])
  expect(r.atRisk).toHaveLength(1)
  expect(r.atRisk[0].poNumber).toBe('LATE')
})

test('campaigns sort by urgency then earliest last-millable day', () => {
  const r = agg([
    line({ variety: 'maize', lastMillableDay: '2026-08-16' }),  // queue
    line({ variety: 'ragi', lastMillableDay: '2026-08-10' }),   // run_now
    line({ variety: 'jowar', lastMillableDay: '2026-08-09' }),  // slipping
  ])
  expect(r.campaigns.map(c => c.variety)).toEqual(['jowar', 'ragi', 'maize'])
})

test('committed target and produced-today pass through; null when uncommitted', () => {
  const r = agg([line({ flourKg: 300 })], {
    committedByVariety: { ragi: 250 }, producedTodayByVariety: { ragi: 80 },
  })
  expect(r.campaigns[0].committedKg).toBe(250)
  expect(r.campaigns[0].producedKg).toBe(80)
  const r2 = agg([line({ flourKg: 300 })])
  expect(r2.campaigns[0].committedKg).toBeNull()
})

test('trend passes through unchanged', () => {
  const r = agg([line({})], { trend: { todayKg: 500, yesterdayKg: 400, avg7Kg: 450 } })
  expect(r.trend).toEqual({ todayKg: 500, yesterdayKg: 400, avg7Kg: 450 })
})
