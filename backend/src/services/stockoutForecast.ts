import type { StockoutRow } from './dailyReview'

export type Category = 'grain' | 'repack' | 'additive' | 'packing'

export interface ResolvedComponent {
  inputId: string
  category: 'grain' | 'repack' | 'additive'
  fraction: number
  appliesYield: boolean
  yieldPct: number
}
export interface BomLine { inputId: string; qtyPerUnit: number }
export interface DemandLine {
  poNumber: string
  dueDate: Date
  remainingUnits: number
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
      qty: line.remainingUnits * b.qtyPerUnit,
      dueDate: line.dueDate,
      poNumber: line.poNumber,
    })
  }
  return draws
}

const DAY_MS = 24 * 60 * 60 * 1000

export interface BreachResult {
  breachDate: Date | null
  daysToBreach: number | null
  color: 'red' | 'amber' | 'green'
  triggerPo: string | null
}

export function computeBreach(
  onHand: number,
  floor: number,
  draws: Draw[],
  leadTimeDays: number,
  today: Date,
): BreachResult {
  const sorted = [...draws].sort((a, b) => a.dueDate.getTime() - b.dueDate.getTime())
  let balance = onHand
  for (const dr of sorted) {
    balance -= dr.qty
    if (balance < floor) {
      const daysToBreach = Math.ceil((dr.dueDate.getTime() - today.getTime()) / DAY_MS)
      const color = daysToBreach <= leadTimeDays ? 'red' : 'amber'
      return { breachDate: dr.dueDate, daysToBreach, color, triggerPo: dr.poNumber }
    }
  }
  return { breachDate: null, daysToBreach: null, color: 'green', triggerPo: null }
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

export interface RecipeConfig {
  productType: 'milled' | 'blend'
  yieldPct: number
  rawMaterialId?: string | null
  grainRecipe: { rawMaterialId: string; fraction: number }[]
  blendRecipe: { kind: 'intermediate' | 'grain' | 'repack' | 'additive'; ref: string; fraction: number }[]
}

export function resolveRecipe(cfg: RecipeConfig, rawIdByVariety: Record<string, string>): ResolvedComponent[] {
  const y = cfg.yieldPct
  if (cfg.productType === 'milled') {
    if (cfg.grainRecipe.length > 0) {
      return cfg.grainRecipe.map((g) => ({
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
      const inputId = rawIdByVariety[c.ref]
      if (!inputId) continue // unmapped variety — cannot draw
      out.push({ inputId, category: 'grain', fraction: c.fraction, appliesYield: true, yieldPct: y })
    } else {
      out.push({ inputId: c.ref, category: c.kind, fraction: c.fraction, appliesYield: false, yieldPct: y })
    }
  }
  return out
}

const COLOR_RANK: Record<'red' | 'amber' | 'green', number> = { red: 0, amber: 1, green: 2 }

export function aggregateStockoutForecast(args: {
  demands: DemandLine[]
  materials: MaterialSpec[]
  today: Date
}): StockoutRow[] {
  const drawsByInput = new Map<string, Draw[]>()
  for (const line of args.demands) {
    for (const dr of explodeDemand(line)) {
      const arr = drawsByInput.get(dr.inputId) ?? []
      arr.push(dr)
      drawsByInput.set(dr.inputId, arr)
    }
  }
  const rows: StockoutRow[] = args.materials.map((m) => {
    const b = computeBreach(m.onHand, m.floor, drawsByInput.get(m.inputId) ?? [], m.leadTimeDays, args.today)
    return {
      inputId: m.inputId,
      name: m.name,
      category: m.category,
      typeLabel: m.typeLabel,
      onHand: m.onHand,
      breachDate: b.breachDate ? b.breachDate.toISOString() : null,
      daysToBreach: b.daysToBreach,
      leadTimeDays: m.leadTimeDays,
      color: b.color,
      triggerPo: b.triggerPo,
    }
  })
  rows.sort((a, b) => {
    if (COLOR_RANK[a.color] !== COLOR_RANK[b.color]) return COLOR_RANK[a.color] - COLOR_RANK[b.color]
    const ad = a.daysToBreach ?? Infinity
    const bd = b.daysToBreach ?? Infinity
    return ad - bd
  })
  return rows
}
