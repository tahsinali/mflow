import { test } from 'vitest'
import assert from 'assert'
import { resolveRecipe, type RecipeConfig } from './services/stockoutForecast'

test('milled single-grain via rawMaterialId → one grain component, yield applied', () => {
  const cfg: RecipeConfig = { productType: 'milled', yieldPct: 0.9, rawMaterialId: 'rawWheat', milledRecipe: [], blendRecipe: [] }
  const out = resolveRecipe(cfg, {})
  assert.deepEqual(out, [{ inputId: 'rawWheat', category: 'grain', fraction: 1, appliesYield: true, yieldPct: 0.9 }])
})

test('blend splits grain (by variety), repack, additive; grain applies yield, others do not', () => {
  const cfg: RecipeConfig = {
    productType: 'blend', yieldPct: 0.85, rawMaterialId: null, milledRecipe: [],
    blendRecipe: [
      { kind: 'grain', ref: 'ragi', fraction: 0.6 },
      { kind: 'repack', ref: 'rawSpice', fraction: 0.3 },
      { kind: 'additive', ref: 'rawSalt', fraction: 0.1 },
    ],
  }
  const out = resolveRecipe(cfg, { ragi: 'rawRagi' })
  assert.deepEqual(out, [
    { inputId: 'rawRagi', category: 'grain', fraction: 0.6, appliesYield: true, yieldPct: 0.85 },
    { inputId: 'rawSpice', category: 'repack', fraction: 0.3, appliesYield: false, yieldPct: 0.85 },
    { inputId: 'rawSalt', category: 'additive', fraction: 0.1, appliesYield: false, yieldPct: 0.85 },
  ])
})

test('unmapped grain variety is omitted', () => {
  const cfg: RecipeConfig = { productType: 'blend', yieldPct: 0.9, rawMaterialId: null, milledRecipe: [],
    blendRecipe: [{ kind: 'grain', ref: 'unknownVariety', fraction: 1 }] }
  assert.deepEqual(resolveRecipe(cfg, {}), [])
})
