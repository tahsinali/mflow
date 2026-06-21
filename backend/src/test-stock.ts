import { test } from 'vitest'
import assert from 'assert'
import { combineStock, walkProjection } from './services/stock'

test('stock pure-function assertions', () => {
  // combineStock: onHand = produced - consumed + adjustments, per variety.
  const s = combineStock(
    { sharbati: 200, ragi: 40 },   // produced
    { sharbati: 150 },             // consumed
    { sharbati: 10 },              // adjustments (found stock)
  )
  assert.equal(s.sharbati.onHand, 60)   // 200 - 150 + 10
  assert.equal(s.ragi.onHand, 40)       // 40 - 0 + 0
  assert.equal(s.sharbati.produced, 200)

  // walkProjection: balance carries across days; shortfall = first day balance < 0.
  const p = walkProjection(60, [
    { day: '2026-06-18', supply: 0,  demand: 80 },  // 60 - 80 = -20  -> shortfall
    { day: '2026-06-19', supply: 100, demand: 0 },  // -20 + 100 = 80
  ])
  assert.equal(p.shortfallDay, '2026-06-18')
  assert.equal(p.points[1].balance, 80)

  // No shortfall when supply keeps balance >= 0.
  const ok = walkProjection(100, [{ day: '2026-06-18', supply: 0, demand: 50 }])
  assert.equal(ok.shortfallDay, null)
})
