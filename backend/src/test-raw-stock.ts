import { test } from 'vitest'
import assert from 'assert'
import { computeOnHandByMaterial, computeRemainingByLot, lotStatusFromQc } from './services/rawStock'

test('rawStock pure derivations', () => {
  // on-hand per material = Σ signed deltas
  const oh = computeOnHandByMaterial([
    { rawMaterialId: 'wheat', delta: 500 },   // receipt lot A
    { rawMaterialId: 'wheat', delta: 300 },   // receipt lot B
    { rawMaterialId: 'wheat', delta: -200 },  // consumption
    { rawMaterialId: 'maize', delta: 100 },
  ])
  assert.equal(oh.wheat, 600)
  assert.equal(oh.maize, 100)

  // remaining per lot = Σ delta for that lotId
  const rem = computeRemainingByLot([
    { lotId: 'GRN-WH-001', delta: 500 },
    { lotId: 'GRN-WH-001', delta: -200 },
    { lotId: 'GRN-WH-002', delta: 300 },
  ])
  assert.equal(rem['GRN-WH-001'], 300)
  assert.equal(rem['GRN-WH-002'], 300)

  // QC → lot status
  assert.equal(lotStatusFromQc('pass'), 'open')
  assert.equal(lotStatusFromQc('hold'), 'quarantined')
})
