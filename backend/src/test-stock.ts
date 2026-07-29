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

  // qcPassedOnHand clamps to [0, onHand]. The raw residual (producedQcPassed - consumed + adj)
  // underflows negative when pending-QC flour has already been consumed (real prod Sharbati case:
  // produced 51270, consumed 52295, adj 4996, only 38495.5 QC-passed → raw = -8803.5). Clamp to 0
  // so the stock page's derived "pending QC" (onHand - qcPassedOnHand) can't exceed on-hand.
  const clamp = combineStock(
    { sharbati: 51270 }, { sharbati: 52295 }, { sharbati: 4996 }, { sharbati: 38495 },
  )
  assert.equal(clamp.sharbati.onHand, 3971) // 51270 - 52295 + 4996
  assert.equal(clamp.sharbati.qcPassedOnHand, 0, 'negative residual (38495-52295+4996=-8804) clamps to 0')
  // Upper clamp: QC-passed can't exceed on-hand either.
  const over = combineStock({ x: 100 }, { x: 10 }, { x: 0 }, { x: 200 })
  assert.equal(over.x.qcPassedOnHand, 90, 'qcPassedOnHand capped at onHand (90), not 190')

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

  // Safety-stock floor: short when projected balance drops below minKg, even while still positive.
  const belowMin = walkProjection(200, [{ day: '2026-06-18', supply: 0, demand: 80 }], 150)
  assert.equal(belowMin.shortfallDay, '2026-06-18', '120 < 150 floor → short')
  const aboveMin = walkProjection(200, [{ day: '2026-06-18', supply: 0, demand: 30 }], 150)
  assert.equal(aboveMin.shortfallDay, null, '170 >= 150 floor → covered')

  // Day-0 underwater: negative/below-floor on-hand with NO future demand is still short today.
  const negNow = walkProjection(-20, [], 0, '2026-06-17')
  assert.equal(negNow.shortfallDay, '2026-06-17', 'negative on-hand today, no demand → short (not "covered")')
  const belowFloorNow = walkProjection(50, [], 150, '2026-06-17')
  assert.equal(belowFloorNow.shortfallDay, '2026-06-17', '50 < 150 floor today → short')
})
