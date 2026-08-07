import { test } from 'vitest'
import assert from 'assert'
import { resolveMapping, splitBlend } from './services/rawConsumption'

test('blend recipe wins (precedence 1)', () => {
  const m = resolveMapping({ milledRecipe: [{ rawMaterialId: 'a', fraction: 0.6 }, { rawMaterialId: 'b', fraction: 0.4 }] }, 'in_house')
  assert.deepEqual(m, { kind: 'blend', components: [{ rawMaterialId: 'a', fraction: 0.6 }, { rawMaterialId: 'b', fraction: 0.4 }] })
})
test('explicit rawMaterialId → direct (precedence 2)', () => {
  assert.deepEqual(resolveMapping({ rawMaterialId: 'x' }, 'repack'), { kind: 'direct', rawMaterialId: 'x' })
})
test('in_house with neither → single (variety match)', () => {
  assert.deepEqual(resolveMapping(null, 'in_house'), { kind: 'single' })
  assert.deepEqual(resolveMapping({}, 'in_house'), { kind: 'single' })
})
test('repack/outsourced with neither → unconfigured', () => {
  assert.deepEqual(resolveMapping(null, 'repack'), { kind: 'unconfigured' })
  assert.deepEqual(resolveMapping({}, 'outsourced'), { kind: 'unconfigured' })
})
test('empty recipe array is ignored', () => {
  assert.deepEqual(resolveMapping({ milledRecipe: [] }, 'in_house'), { kind: 'single' })
})
test('splitBlend maps each component to its declared lot by rawMaterialId', () => {
  const r = splitBlend(100, [{ rawMaterialId: 'a', fraction: 0.6 }, { rawMaterialId: 'b', fraction: 0.4 }],
    [{ lotId: 'L-A', rawMaterialId: 'a' }, { lotId: 'L-B', rawMaterialId: 'b' }])
  assert.deepEqual(r.missing, [])
  assert.deepEqual(r.debits, [
    { lotId: 'L-A', rawMaterialId: 'a', qty: 60 },
    { lotId: 'L-B', rawMaterialId: 'b', qty: 40 },
  ])
})
test('splitBlend reports a component with no declared lot as missing', () => {
  const r = splitBlend(100, [{ rawMaterialId: 'a', fraction: 0.6 }, { rawMaterialId: 'b', fraction: 0.4 }],
    [{ lotId: 'L-A', rawMaterialId: 'a' }])
  assert.deepEqual(r.missing, ['b'])
  assert.deepEqual(r.debits, [{ lotId: 'L-A', rawMaterialId: 'a', qty: 60 }])
})
