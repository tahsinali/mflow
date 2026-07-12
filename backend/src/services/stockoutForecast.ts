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
