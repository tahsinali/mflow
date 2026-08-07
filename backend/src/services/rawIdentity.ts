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
// Multi-component products (a multi-grain milledRecipe grist, or an assembled blendRecipe — either way no
// single rawMaterialId) resolve to `null` here; their components each carry their own material and are
// handled by the recipe-specific paths (resolveMapping / consumeBlend).
//
// NO varietyKey fallback: resolution is EXCLUSIVELY the config's rawMaterialId. A single-grain product
// whose config never had rawMaterialId populated resolves to `null` (unresolved) rather than silently
// guessing a RawMaterial by varietyKey === productKey — that guess is exactly what mis-scoped
// besan→chana-dal (product key 'besan' has no 'besan' material; the chana lot lives under 'chana-dal').
// An unresolved single-grain product is a CONFIG ERROR to fix (set rawMaterialId); callers surface it
// loudly (the repack gate returns 0-on-hand, the lot picker offers nothing) instead of papering over it.
import ProductConfig from '../models/ProductConfig'

// Batch resolver: grainVariety/productKey → RawMaterial _id (string). Varieties with no config
// rawMaterialId (blends, unconfigured/misconfigured products) are simply absent from the returned map —
// there is deliberately no varietyKey fallback.
export async function rawMaterialIdByVariety(
  orgId: string, varieties: (string | null | undefined)[],
): Promise<Map<string, string>> {
  const keys = [...new Set(varieties.filter((v): v is string => !!v))]
  const out = new Map<string, string>()
  if (!keys.length) return out
  const cfgs = await ProductConfig.find({ orgId, productKey: { $in: keys } })
    .select('productKey rawMaterialId').lean() as { productKey: string; rawMaterialId?: unknown }[]
  for (const c of cfgs) {
    if (c.rawMaterialId) out.set(String(c.productKey), String(c.rawMaterialId))
  }
  return out
}

// Single-variety convenience.
export async function resolveRawMaterialId(orgId: string, grainVariety: string | null | undefined): Promise<string | null> {
  if (!grainVariety) return null
  const m = await rawMaterialIdByVariety(orgId, [grainVariety])
  return m.get(grainVariety) ?? null
}
