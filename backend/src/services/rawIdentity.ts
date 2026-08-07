// Authoritative product → raw-material resolution.
//
// A product is identified by its `grainVariety` (== `ProductConfig.productKey`, e.g. 'besan', 'bajra',
// 'Garam masala'). The raw material it draws from is the config's explicit `rawMaterialId` FK — set for
// repack products AND single-grain in-house products. That FK is the ONLY reliable link: a material's
// own `varietyKey` (e.g. 'chana-dal', 'pearl-millet', 'garam-masala') is frequently DIFFERENT from the
// product key that consumes it, so any code that resolves a material by `varietyKey === grainVariety`
// silently breaks for those products. This module is the single place that answers "which raw material
// does this product draw from", so no caller re-derives it from that fragile string match.
//
// Blend products (ProductConfig.grainRecipe, no single rawMaterialId) resolve to `null` here — their
// components each carry their own rawMaterialId and are handled by the blend-specific paths.
//
// Legacy fallback: for a single-grain config that never had `rawMaterialId` populated (the historical
// "single" mapping that relied on varietyKey === productKey), fall back to a RawMaterial whose
// varietyKey equals the product key. Deterministic tiebreak by _id — varietyKey is indexed, not unique.
import ProductConfig from '../models/ProductConfig'
import RawMaterial from '../models/RawMaterial'

// Batch resolver: grainVariety/productKey → RawMaterial _id (string). Varieties with no direct FK and
// no varietyKey match (blends, unconfigured products) are simply absent from the returned map.
export async function rawMaterialIdByVariety(
  orgId: string, varieties: (string | null | undefined)[],
): Promise<Map<string, string>> {
  const keys = [...new Set(varieties.filter((v): v is string => !!v))]
  const out = new Map<string, string>()
  if (!keys.length) return out
  const cfgs = await ProductConfig.find({ orgId, productKey: { $in: keys } })
    .select('productKey rawMaterialId').lean() as { productKey: string; rawMaterialId?: unknown }[]
  const cfgByKey = new Map(cfgs.map(c => [String(c.productKey), c]))
  const needFallback: string[] = []
  for (const k of keys) {
    const cfg = cfgByKey.get(k)
    if (cfg?.rawMaterialId) out.set(k, String(cfg.rawMaterialId))
    else needFallback.push(k)
  }
  if (needFallback.length) {
    const raws = await RawMaterial.find({ orgId, varietyKey: { $in: needFallback } })
      .select('_id varietyKey').sort({ _id: 1 }).lean() as { _id: unknown; varietyKey: string }[]
    for (const r of raws) {
      const k = String(r.varietyKey)
      if (!out.has(k)) out.set(k, String(r._id))   // first by _id (deterministic; varietyKey isn't unique)
    }
  }
  return out
}

// Single-variety convenience.
export async function resolveRawMaterialId(orgId: string, grainVariety: string | null | undefined): Promise<string | null> {
  if (!grainVariety) return null
  const m = await rawMaterialIdByVariety(orgId, [grainVariety])
  return m.get(grainVariety) ?? null
}
