import { test } from 'vitest'
import assert from 'assert'
import { resolveMapping } from './services/rawConsumption'

test('blend recipe wins (precedence 1)', () => {
  const m = resolveMapping({ grainRecipe: [{ rawMaterialId: 'a', fraction: 0.6 }, { rawMaterialId: 'b', fraction: 0.4 }] }, 'in_house')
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
  assert.deepEqual(resolveMapping({ grainRecipe: [] }, 'in_house'), { kind: 'single' })
})
