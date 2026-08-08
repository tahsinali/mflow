// Regression coverage for the varietyKey≠grainVariety bug class: the authoritative product→raw
// resolver, and the two service reads that previously keyed off varietyKey === grainVariety.
import { beforeAll, describe, expect, it } from 'vitest'
import { connectDB } from './db'
import ProductConfig from './models/ProductConfig'
import RawMaterialLedger from './models/RawMaterialLedger'
import { rawMaterialIdByVariety, resolveRawMaterialId } from './services/rawIdentity'
import { scanInventory } from './services/availability'
import { makeRawMaterial, makeJob } from './test/http'

beforeAll(async () => { await connectDB() })

describe('rawMaterialIdByVariety — authoritative product→raw resolution', () => {
  it('resolves via ProductConfig.rawMaterialId even when productKey ≠ material varietyKey', async () => {
    const ORG = 'org-rawid-1'
    const raw = await makeRawMaterial(ORG, { name: 'Bengal Gram', varietyKey: 'chana-dal', category: 'grain' })
    await ProductConfig.create({ orgId: ORG, productKey: 'besan', rawMaterialId: raw._id, updatedBy: 'seed' })
    const map = await rawMaterialIdByVariety(ORG, ['besan'])
    expect(map.get('besan')).toBe(String(raw._id))
    expect(await resolveRawMaterialId(ORG, 'besan')).toBe(String(raw._id))
  })

  it('resolves to null (no varietyKey fallback) for a config missing rawMaterialId', async () => {
    // A single-grain config that never had rawMaterialId set must NOT silently guess a material by
    // varietyKey === productKey — that guess is what mis-scoped besan. Unresolved = null = loud failure
    // at the caller (gate blocks / picker offers nothing), signalling a config to fix.
    const ORG = 'org-rawid-2'
    await makeRawMaterial(ORG, { name: 'Ragi', varietyKey: 'ragi', category: 'grain' })
    await ProductConfig.create({ orgId: ORG, productKey: 'ragi', updatedBy: 'seed' })   // no rawMaterialId
    expect(await resolveRawMaterialId(ORG, 'ragi')).toBeNull()
    expect((await rawMaterialIdByVariety(ORG, ['ragi'])).has('ragi')).toBe(false)
  })
})

describe('scanInventory — projected grain shortage attributes to the right material', () => {
  it('flags projectedShort on the divergent product\'s material (besan demand → chana-dal), not by varietyKey', async () => {
    const ORG = 'org-scan-besan'
    const raw = await makeRawMaterial(ORG, {
      name: 'Bengal Gram', varietyKey: 'chana-dal', category: 'grain',
      amberThreshold: 0, redThreshold: 0,
    })
    // 10 kg on hand.
    await RawMaterialLedger.create({ orgId: ORG, rawMaterialId: raw._id, lotId: 'L1', delta: 10, reason: 'receipt', createdBy: 'seed' })
    await ProductConfig.create({ orgId: ORG, productKey: 'besan', rawMaterialId: raw._id, yieldPct: 0.92, updatedBy: 'seed' })
    // Upcoming besan job demanding far more than 10 kg of grain (1000 units × 1000 g = 1000 kg flour).
    await makeJob(ORG, {
      grainVariety: 'besan', productionMode: 'in_house', targetUnits: 1000, packSizeGrams: 1000,
      deliveryDeadline: new Date(Date.now() + 864e5), status: 'pending',
    })
    const rows = await scanInventory(ORG)
    const chana = rows.find(r => r.kind === 'raw' && r.refId === String(raw._id))
    expect(chana, 'chana-dal raw row present').toBeTruthy()
    expect(chana!.projectedShort).toBe(true)   // besan demand must land on chana-dal, not vanish
  })

  it('forecasts an ASSEMBLY blend\'s additive-component demand onto that material', async () => {
    // A blend (productType:'blend') has no single rawMaterialId. Its grain components are milled to
    // order (sub-jobs, counted separately), but its ADDITIVE/repack components are drawn straight from
    // raw lots and were previously never charged to any material's projectedShort.
    const ORG = 'org-scan-blend'
    const cocoa = await makeRawMaterial(ORG, { name: 'Cocoa', varietyKey: 'cocoa', category: 'additive', amberThreshold: 0, redThreshold: 0 })
    await RawMaterialLedger.create({ orgId: ORG, rawMaterialId: cocoa._id, lotId: 'C1', delta: 1, reason: 'receipt', createdBy: 'seed' })   // 1 kg
    await makeRawMaterial(ORG, { name: 'Wheat', varietyKey: 'wheat', category: 'grain', amberThreshold: 0, redThreshold: 0 })
    await ProductConfig.create({ orgId: ORG, productKey: 'choco-blend', productType: 'blend', kgPerDrum: 70, updatedBy: 'seed',
      blendRecipe: [{ kind: 'grain', ref: 'wheat', fraction: 0.9 }, { kind: 'additive', ref: String(cocoa._id), fraction: 0.1 }] })
    // 1000 units × 1000 g = 1000 kg output → cocoa demand 100 kg ≫ 1 kg on hand.
    await makeJob(ORG, { grainVariety: 'choco-blend', productionMode: 'in_house', targetUnits: 1000, packSizeGrams: 1000,
      deliveryDeadline: new Date(Date.now() + 864e5), status: 'pending' })
    const rows = await scanInventory(ORG)
    const cocoaRow = rows.find(r => r.kind === 'raw' && r.refId === String(cocoa._id))
    expect(cocoaRow, 'cocoa raw row present').toBeTruthy()
    expect(cocoaRow!.projectedShort).toBe(true)
  })

  it('forecasts a MULTI-GRAIN milled product\'s component demand onto each grain material', async () => {
    // A multi-grain milled product (milledRecipe, e.g. multigrain) also resolves to no single
    // rawMaterialId and is NOT sub-jobbed — its component grain demand must be split by fraction.
    const ORG = 'org-scan-multigrain'
    const wheat = await makeRawMaterial(ORG, { name: 'Wheat', varietyKey: 'wheat', category: 'grain', amberThreshold: 0, redThreshold: 0 })
    await RawMaterialLedger.create({ orgId: ORG, rawMaterialId: wheat._id, lotId: 'W1', delta: 10, reason: 'receipt', createdBy: 'seed' })   // 10 kg
    const ragi = await makeRawMaterial(ORG, { name: 'Ragi', varietyKey: 'ragi', category: 'grain', amberThreshold: 0, redThreshold: 0 })
    await ProductConfig.create({ orgId: ORG, productKey: 'multigrain', yieldPct: 0.92, kgPerDrum: 70, updatedBy: 'seed',
      milledRecipe: [{ rawMaterialId: wheat._id, fraction: 0.6 }, { rawMaterialId: ragi._id, fraction: 0.4 }] })
    // 1000 kg flour ÷ 0.92 ≈ 1087 kg grist; wheat 0.6 → ~652 kg ≫ 10 kg on hand.
    await makeJob(ORG, { grainVariety: 'multigrain', productionMode: 'in_house', targetUnits: 1000, packSizeGrams: 1000,
      deliveryDeadline: new Date(Date.now() + 864e5), status: 'pending' })
    const rows = await scanInventory(ORG)
    const wheatRow = rows.find(r => r.kind === 'raw' && r.refId === String(wheat._id))
    expect(wheatRow, 'wheat raw row present').toBeTruthy()
    expect(wheatRow!.projectedShort).toBe(true)
  })
})
