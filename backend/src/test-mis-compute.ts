import { test, expect } from 'vitest'
import { computeMis, type MisInputs } from './services/mis'

const base: MisInputs = {
  channels: [
    { channel: 'G1', clientName: 'FirstClub', netRevenue: 6000, rawMaterialCost: 3000, packingCost: 500, units: 100, channelDirectCost: 300 },
    { channel: 'G2', clientName: 'Zomato',    netRevenue: 4000, rawMaterialCost: 2000, packingCost: 300, units: 100, channelDirectCost: 700 },
  ],
  labourPool: 1000,      // split by units: 100/200 each → 500/500
  overheadTotal: 500,    // split by revenue: 6000/10000 & 4000/10000 → 300/200
}

test('CM1/CM2/EBITDA per channel with unit-labour and revenue-overhead allocation', () => {
  const r = computeMis(base)
  const g1 = r.channels.find(c => c.channel === 'G1')!
  // CM1 = 6000 - 3000 - 500 - 500(labour) = 2000
  expect(g1.labour).toBe(500)
  expect(g1.cm1).toBe(2000)
  // CM2 = 2000 - 300 = 1700
  expect(g1.cm2).toBe(1700)
  // EBITDA = 1700 - 300(overhead) = 1400
  expect(g1.overhead).toBe(300)
  expect(g1.ebitda).toBe(1400)
})

test('company row sums channels and carries full pools', () => {
  const r = computeMis(base)
  expect(r.company.netRevenue).toBe(10000)
  expect(r.company.labour).toBe(1000)
  expect(r.company.overhead).toBe(500)
  // CM1 = 10000 - 5000 - 800 - 1000 = 3200 ; CM2 = 3200-1000=2200 ; EBITDA=2200-500=1700
  expect(r.company.cm1).toBe(3200)
  expect(r.company.cm2).toBe(2200)
  expect(r.company.ebitda).toBe(1700)
  expect(r.company.ebitdaPct).toBeCloseTo(17, 5)
})

test('zero units and zero revenue do not divide-by-zero', () => {
  const r = computeMis({ channels: [{ channel: 'G', clientName: 'X', netRevenue: 0, rawMaterialCost: 0, packingCost: 0, units: 0, channelDirectCost: 0 }], labourPool: 1000, overheadTotal: 500 })
  expect(r.channels[0].labour).toBe(0)
  expect(r.channels[0].overhead).toBe(0)
  expect(r.channels[0].ebitdaPct).toBe(0)
})
