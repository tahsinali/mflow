import ClientSkuMapping from '../models/ClientSkuMapping'
import ProductConfig from '../models/ProductConfig'
import MaterialBom from '../models/MaterialBom'
import CartonConfig from '../models/CartonConfig'
import QualitySpec from '../models/QualitySpec'

// Marking a launch live is the ONE place this module can stop a half-configured product reaching the
// floor: it verifies the config rows the rest of MFlow depends on actually exist. Which rows are
// required depends on the SKU's productionMode.
//
//   row              | in_house | repack | outsourced
//   ClientSkuMapping |    ✓     |   ✓    |     ✓
//   ProductConfig    |    ✓     |   ✓    |     —
//   MaterialBom      |    ✓     |   ✓    |     —
//   CartonConfig     |    ✓     |   ✓    |     —
//   QualitySpec      |    ✓     |   —    |     —
//
// Outsourced goods arrive finished, so no recipe, BOM, carton or intermediate-goods spec applies.
export interface MissingRow { row: string; label: string; link: string }

export interface GoLiveCheck {
  ok: boolean
  missing: MissingRow[]
  productionMode: string | null
  productKey: string | null
}

export async function checkGoLiveConfig(
  orgId: string,
  launch: { clientSku?: string | null; clientGstin?: string | null; grainVariety?: string | null },
): Promise<GoLiveCheck> {
  const missing: MissingRow[] = []
  const clientSku = launch.clientSku ?? ''

  const filter: Record<string, unknown> = { orgId, clientSku }
  if (launch.clientGstin) filter.clientGstin = launch.clientGstin
  const mapping = await ClientSkuMapping.findOne(filter).lean() as any

  if (!mapping || mapping.status !== 'confirmed') {
    missing.push({
      row: 'ClientSkuMapping',
      label: mapping ? `SKU ${clientSku} is still pending confirmation` : `No confirmed SKU row for ${clientSku}`,
      link: '/finished-goods/config',
    })
    // Without the mapping there is no productionMode, so nothing downstream can be judged. Report
    // the one thing that IS known rather than inventing failures for rows we can't scope.
    return { ok: false, missing, productionMode: null, productKey: null }
  }

  const mode = String(mapping.productionMode ?? 'in_house')
  const productKey: string | null = launch.grainVariety ?? mapping.grainVariety ?? null

  if (mode !== 'outsourced') {
    // ProductConfig "has a recipe" means EXACTLY ONE of rawMaterialId / milledRecipe / blendRecipe is
    // populated — the model's own invariant. A stub with all three empty is not a recipe, and
    // needsReview:true marks an auto-created stub that no human has saved.
    const cfg = productKey ? await ProductConfig.findOne({ orgId, productKey }).lean() as any : null
    const recipeCount = cfg
      ? [!!cfg.rawMaterialId, (cfg.milledRecipe ?? []).length > 0, (cfg.blendRecipe ?? []).length > 0].filter(Boolean).length
      : 0
    if (!cfg || cfg.needsReview === true || recipeCount !== 1) {
      missing.push({
        row: 'ProductConfig',
        label: !productKey ? 'No product recipe: the launch has no grain variety linked'
          : !cfg ? `No product recipe for ${productKey}`
          : cfg.needsReview === true ? `Recipe for ${productKey} is an unreviewed stub`
          : `Recipe for ${productKey} has no single ingredient source`,
        link: '/intermediate-goods/config',
      })
    }

    const bom = await MaterialBom.findOne({ orgId, productSku: clientSku }).lean() as any
    if (!bom || !(bom.lines ?? []).length) {
      missing.push({ row: 'MaterialBom', label: `No packing-material BOM for ${clientSku}`, link: '/materials/config' })
    }

    const psg = Number(mapping.packSizeGrams)
    const carton = Number.isFinite(psg) && psg > 0
      ? await CartonConfig.findOne({ orgId, packSizeGrams: psg }).lean() as any
      : null
    if (!carton) {
      missing.push({
        row: 'CartonConfig',
        label: Number.isFinite(psg) && psg > 0 ? `No packs-per-carton set for ${psg}g` : 'SKU has no pack size, so no carton config applies',
        link: '/admin',
      })
    }
  }

  if (mode === 'in_house') {
    // A QualitySpec copied from another product carries needsReview:true and evaluateReading treats
    // it as no spec at all — so an unreviewed limit must NOT satisfy this check. These numbers end
    // up on a customer certificate.
    const specs = productKey
      ? await QualitySpec.countDocuments({
          orgId, stage: 'intermediate_goods', subjectRef: productKey, active: true, needsReview: false,
        })
      : 0
    if (!specs) {
      missing.push({
        row: 'QualitySpec',
        label: productKey ? `No reviewed quality spec for ${productKey}` : 'No quality spec: the launch has no grain variety linked',
        link: '/quality/specs',
      })
    }
  }

  return { ok: missing.length === 0, missing, productionMode: mode, productKey }
}
