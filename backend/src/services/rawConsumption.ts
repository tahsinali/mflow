export type Mapping =
  | { kind: 'single' }
  | { kind: 'blend'; components: { rawMaterialId: string; fraction: number }[] }
  | { kind: 'direct'; rawMaterialId: string }
  | { kind: 'unconfigured' }

// Precedence: grainRecipe (blend) → rawMaterialId (direct) → in_house single-grain → unconfigured.
export function resolveMapping(
  cfg: { rawMaterialId?: unknown; grainRecipe?: { rawMaterialId: unknown; fraction: number }[] } | null,
  mode: 'in_house' | 'outsourced' | 'repack',
): Mapping {
  const recipe = cfg?.grainRecipe
  if (recipe && recipe.length > 0) {
    return { kind: 'blend', components: recipe.map(c => ({ rawMaterialId: String(c.rawMaterialId), fraction: Number(c.fraction) })) }
  }
  if (cfg?.rawMaterialId) return { kind: 'direct', rawMaterialId: String(cfg.rawMaterialId) }
  if (mode === 'in_house') return { kind: 'single' }
  return { kind: 'unconfigured' }
}

export interface DeclaredLot { lotId: string; rawMaterialId: string }
export interface Debit { lotId: string; rawMaterialId: string; qty: number }

export function splitBlend(
  milledTotalKg: number,
  components: { rawMaterialId: string; fraction: number }[],
  declared: DeclaredLot[],
): { debits: Debit[]; missing: string[] } {
  const byMaterial = new Map(declared.map(d => [d.rawMaterialId, d.lotId]))
  const debits: Debit[] = []
  const missing: string[] = []
  for (const c of components) {
    const lotId = byMaterial.get(c.rawMaterialId)
    if (!lotId) { missing.push(c.rawMaterialId); continue }
    debits.push({ lotId, rawMaterialId: c.rawMaterialId, qty: milledTotalKg * c.fraction })
  }
  return { debits, missing }
}
