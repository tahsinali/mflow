// Coverage engine: given firm open-PO demand and current on-hand, answer one question per material —
// "can I fulfil the orders already on the books?" — and roll it up per PO ("can I fulfil THIS PO?").
// This is a pure quantity check: no dates drive the headline, no demand is predicted. We only net firm
// orders against stock. (We retired the old "days to breach" forecast: its breach date was anchored to
// dispatch, not to when production actually consumes the material, so it systematically under-warned.)

export type Category = 'grain' | 'repack' | 'additive' | 'packing'

export interface ResolvedComponent {
  inputId: string
  category: 'grain' | 'repack' | 'additive'
  fraction: number
  appliesYield: boolean
  yieldPct: number
}
// `unitsNeeding` = units of this SKU that still require this material, netted by the production count
// at the material's OWN consumption stage (labels by coded units, containers by packed units). This is
// per-material because one order line consumes different materials at different stages.
export interface BomLine { inputId: string; qtyPerUnit: number; unitsNeeding: number }
export interface DemandLine {
  poNumber: string
  dueDate: Date
  remainingUnits: number // for recipe (grain/repack/additive) draws — netted by packed units
  packSizeGrams: number
  recipe: ResolvedComponent[]
  bomLines: BomLine[]
}
export interface Draw {
  inputId: string
  category: Category
  qty: number
  dueDate: Date
  poNumber: string
}

export function explodeDemand(line: DemandLine): Draw[] {
  const finishedKg = (line.remainingUnits * line.packSizeGrams) / 1000
  const draws: Draw[] = []
  for (const c of line.recipe) {
    const yieldFactor = c.appliesYield && c.yieldPct > 0 ? 1 / c.yieldPct : 1
    draws.push({
      inputId: c.inputId,
      category: c.category,
      qty: finishedKg * c.fraction * yieldFactor,
      dueDate: line.dueDate,
      poNumber: line.poNumber,
    })
  }
  for (const b of line.bomLines) {
    draws.push({
      inputId: b.inputId,
      category: 'packing',
      qty: b.unitsNeeding * b.qtyPerUnit,
      dueDate: line.dueDate,
      poNumber: line.poNumber,
    })
  }
  return draws
}

export interface MaterialSpec {
  inputId: string
  name: string
  category: Category
  typeLabel: string
  onHand: number
  floor: number
  leadTimeDays: number
}

// One draw's slice of on-hand after firm orders ahead of it (earlier dispatch = higher priority) have
// been served. shortfall = the part of this draw's demand that stock cannot cover.
export interface Allocation {
  inputId: string
  poNumber: string
  dueDate: Date
  required: number
  allocated: number
  shortfall: number
}

// Available-to-promise walk. For each material, serve its draws in dispatch-date order (ties broken by
// PO number for determinism), drawing down a shared on-hand pool. Whatever a draw can't get is its
// shortfall — the later-dispatch PO loses the race, which is exactly the PO to act on.
export function allocateDraws(drawsByInput: Map<string, Draw[]>, materials: MaterialSpec[]): Allocation[] {
  const onHandById = new Map(materials.map(m => [m.inputId, m.onHand]))
  const allocations: Allocation[] = []
  for (const [inputId, draws] of drawsByInput) {
    const sorted = [...draws].sort(
      (a, b) => a.dueDate.getTime() - b.dueDate.getTime() || a.poNumber.localeCompare(b.poNumber),
    )
    let pool = onHandById.get(inputId) ?? 0
    for (const dr of sorted) {
      const avail = Math.max(0, pool)
      const allocated = Math.min(avail, dr.qty)
      allocations.push({ inputId, poNumber: dr.poNumber, dueDate: dr.dueDate, required: dr.qty, allocated, shortfall: dr.qty - allocated })
      pool -= allocated
    }
  }
  return allocations
}

export interface RecipeConfig {
  productType: 'milled' | 'blend'
  yieldPct: number
  rawMaterialId?: string | null
  milledRecipe: { rawMaterialId: string; fraction: number }[]
  blendRecipe: { kind: 'intermediate' | 'grain' | 'repack' | 'additive'; ref: string; fraction: number }[]
}

export function resolveRecipe(cfg: RecipeConfig, rawIdByVariety: Record<string, string>, products?: Map<string, RecipeConfig>): ResolvedComponent[] {
  const y = cfg.yieldPct
  if (cfg.productType === 'milled') {
    if (cfg.milledRecipe.length > 0) {
      return cfg.milledRecipe.map((g) => ({
        inputId: g.rawMaterialId, category: 'grain' as const, fraction: g.fraction, appliesYield: true, yieldPct: y,
      }))
    }
    if (cfg.rawMaterialId) {
      return [{ inputId: cfg.rawMaterialId, category: 'grain', fraction: 1, appliesYield: true, yieldPct: y }]
    }
    return []
  }
  // blend
  const out: ResolvedComponent[] = []
  for (const c of cfg.blendRecipe) {
    if (c.kind === 'grain' || c.kind === 'intermediate') {
      // A grain row names a milled flour product (the recipe page and the flour pool key on productKey), so its grains
      // and yield are that product's. A ref that is only a raw material's varietyKey still resolves below.
      const flour = products?.get(c.ref)
      const grist = flour && flour.productType === 'milled' ? resolveRecipe(flour, rawIdByVariety) : []
      if (grist.length) {
        for (const g of grist) out.push({ ...g, fraction: g.fraction * c.fraction })
        continue
      }
      const inputId = rawIdByVariety[c.ref]
      if (!inputId) continue // unmapped variety — cannot draw
      out.push({ inputId, category: 'grain', fraction: c.fraction, appliesYield: true, yieldPct: y })
    } else {
      out.push({ inputId: c.ref, category: c.kind, fraction: c.fraction, appliesYield: false, yieldPct: y })
    }
  }
  return out
}

// The stored ProductConfig as the plain shape resolveRecipe reads.
export function toRecipeConfig(cfg: any): RecipeConfig {
  return {
    productType: cfg.productType as RecipeConfig['productType'],
    yieldPct: cfg.yieldPct ?? 0.92,
    rawMaterialId: cfg.rawMaterialId ? String(cfg.rawMaterialId) : null,
    milledRecipe: (cfg.milledRecipe ?? []).map((g: { rawMaterialId: unknown; fraction: number }) => ({
      rawMaterialId: String(g.rawMaterialId), fraction: g.fraction,
    })),
    blendRecipe: (cfg.blendRecipe ?? []).map((b: { kind: string; ref: string; fraction: number }) => ({
      kind: b.kind as 'intermediate' | 'grain' | 'repack' | 'additive', ref: b.ref, fraction: b.fraction,
    })),
  }
}

// ── coverage projections ───────────────────────────────────────────────────────

// 'short' = firm orders can't be filled from stock (the hard, act-now signal). 'below_floor' = orders
// ARE coverable but doing so leaves you under your safety floor (a softer reorder-soon nudge). 'ok' = fine.
export type CoverageStatus = 'short' | 'below_floor' | 'ok'

export interface CoverageMaterialRow {
  inputId: string
  name: string
  category: Category
  typeLabel: string
  onHand: number
  floor: number
  leadTimeDays: number
  committed: number // total firm demand across open POs
  allocated: number // how much of it stock can serve
  shortfall: number // committed − allocated (≥ 0)
  status: CoverageStatus
  shortedPos: string[] // POs this material can't fully serve, soonest-dispatch first
  // Incoming supply already ordered: Σ(qtyOrdered − qtyReceived) over placed material POs
  // (approved/sent/partially_received). Informational — does NOT change shortfall/status (that's
  // real until goods are received); it tells the manager "a PO is already on the way".
  onOrder?: number
  onOrderPos?: string[] // the placed PO numbers bringing this material in
}
export interface CoverageShortLine { inputId: string; name: string; typeLabel: string; required: number; shortfall: number }
export interface CoveragePoRow { poNumber: string; dueDate: Date; fulfillable: boolean; shortLines: CoverageShortLine[] }
export interface CoverageResult { materials: CoverageMaterialRow[]; pos: CoveragePoRow[] }

const STATUS_RANK: Record<CoverageStatus, number> = { short: 0, below_floor: 1, ok: 2 }

export function aggregateCoverage(args: {
  demands: DemandLine[]
  materials: MaterialSpec[]
}): CoverageResult {
  const drawsByInput = new Map<string, Draw[]>()
  for (const line of args.demands) {
    for (const dr of explodeDemand(line)) {
      const arr = drawsByInput.get(dr.inputId) ?? []
      arr.push(dr)
      drawsByInput.set(dr.inputId, arr)
    }
  }
  const allocations = allocateDraws(drawsByInput, args.materials)
  const byInput = new Map<string, Allocation[]>()
  for (const a of allocations) {
    const arr = byInput.get(a.inputId) ?? []
    arr.push(a)
    byInput.set(a.inputId, arr)
  }
  const specById = new Map(args.materials.map(m => [m.inputId, m]))

  // ── per-material rollup (every material, so category views stay populated) ──
  const materials: CoverageMaterialRow[] = args.materials.map(m => {
    const allocs = byInput.get(m.inputId) ?? []
    const committed = allocs.reduce((s, a) => s + a.required, 0)
    const allocated = allocs.reduce((s, a) => s + a.allocated, 0)
    const shortfall = Math.max(0, committed - allocated)
    const shortedPos = [...allocs].filter(a => a.shortfall > 1e-6)
      .sort((a, b) => a.dueDate.getTime() - b.dueDate.getTime() || a.poNumber.localeCompare(b.poNumber))
      .map(a => a.poNumber)
      .filter((po, i, arr) => arr.indexOf(po) === i)
    const status: CoverageStatus =
      shortfall > 1e-6 ? 'short'
      : (m.onHand - committed) < m.floor ? 'below_floor'
      : 'ok'
    return {
      inputId: m.inputId, name: m.name, category: m.category, typeLabel: m.typeLabel,
      onHand: m.onHand, floor: m.floor, leadTimeDays: m.leadTimeDays,
      committed, allocated, shortfall, status, shortedPos,
    }
  })
  materials.sort((a, b) =>
    STATUS_RANK[a.status] - STATUS_RANK[b.status] || b.shortfall - a.shortfall || b.committed - a.committed)

  // ── per-PO rollup (can I fulfil this PO from stock?) ──
  const byPo = new Map<string, Allocation[]>()
  for (const a of allocations) {
    const arr = byPo.get(a.poNumber) ?? []
    arr.push(a)
    byPo.set(a.poNumber, arr)
  }
  const pos: CoveragePoRow[] = [...byPo.entries()].map(([poNumber, allocs]) => {
    const dueDate = allocs.reduce((min, a) => (a.dueDate < min ? a.dueDate : min), allocs[0].dueDate)
    const shortLines: CoverageShortLine[] = allocs
      .filter(a => a.shortfall > 1e-6)
      .map(a => {
        const spec = specById.get(a.inputId)
        return { inputId: a.inputId, name: spec?.name ?? a.inputId, typeLabel: spec?.typeLabel ?? '', required: a.required, shortfall: a.shortfall }
      })
      .sort((a, b) => b.shortfall - a.shortfall)
    return { poNumber, dueDate, fulfillable: shortLines.length === 0, shortLines }
  })
  pos.sort((a, b) =>
    Number(a.fulfillable) - Number(b.fulfillable) || a.dueDate.getTime() - b.dueDate.getTime() || a.poNumber.localeCompare(b.poNumber))

  return { materials, pos }
}
