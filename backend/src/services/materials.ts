export type LedgerDelta = { materialId: string; delta: number }
export type StockStatus = 'ok' | 'amber' | 'red' | 'out'

// On-hand per material = sum of signed ledger deltas. Single source of truth.
export function computeOnHand(deltas: LedgerDelta[]): Record<string, number> {
  const out: Record<string, number> = {}
  for (const d of deltas) out[d.materialId] = (out[d.materialId] ?? 0) + d.delta
  return out
}

// out at/below 0; red when <= redThreshold; amber when <= amberThreshold; else ok.
export function evaluateStatus(onHand: number, amber: number, red: number): StockStatus {
  if (onHand <= 0) return 'out'
  if (onHand <= red) return 'red'
  if (onHand <= amber) return 'amber'
  return 'ok'
}

export function severityForStatus(s: StockStatus): 'info' | 'warning' | 'critical' | null {
  if (s === 'amber') return 'info'
  if (s === 'red') return 'warning'
  if (s === 'out') return 'critical'
  return null
}

export type BomLine = { materialId: string; qty: number; isDefault: boolean }

export function defaultLines(lines: BomLine[]): BomLine[] {
  return lines.filter(l => l.isDefault)
}

// Negative ledger deltas for what the packer actually used on `units` packed.
export function consumptionDeltas(
  picked: { materialId: string; qtyPerUnit: number }[], units: number,
): LedgerDelta[] {
  return picked.map(p => ({ materialId: p.materialId, delta: -Math.round(p.qtyPerUnit * units) }))
}

export type MaterialFlag = { materialId: string; status: StockStatus; severity: 'info'|'warning'|'critical' }

export function flagsForOnHand(
  items: { id: string; onHand: number; amber: number; red: number }[],
): MaterialFlag[] {
  const out: MaterialFlag[] = []
  for (const it of items) {
    const status = evaluateStatus(it.onHand, it.amber, it.red)
    const severity = severityForStatus(status)
    if (severity) out.push({ materialId: it.id, status, severity })
  }
  return out
}

// Total demanded qty per material across scheduled jobs (default BOM lines only).
export function expandBomDemand(
  boms: { sku: string; lines: BomLine[] }[],
  jobs: { sku: string; units: number }[],
): Record<string, number> {
  const bySku = new Map(boms.map(b => [b.sku, defaultLines(b.lines)]))
  const out: Record<string, number> = {}
  for (const job of jobs) {
    for (const line of bySku.get(job.sku) ?? [])
      out[line.materialId] = (out[line.materialId] ?? 0) + line.qty * job.units
  }
  return out
}

export function suggestOrderQty(par: number, onHand: number, orderMultiple: number): number {
  // A negative book figure means a count is due, not that the shortfall needs buying on top of par.
  const need = par - Math.max(0, onHand)
  if (need <= 0) return 0
  const mult = orderMultiple > 0 ? orderMultiple : 1
  return Math.ceil(need / mult) * mult
}

export function groupLowByVendor(
  items: { materialId: string; vendorId: string; qty: number }[],
): Record<string, { materialId: string; qty: number }[]> {
  const out: Record<string, { materialId: string; qty: number }[]> = {}
  for (const it of items) {
    (out[it.vendorId] ??= []).push({ materialId: it.materialId, qty: it.qty })
  }
  return out
}

// Apply a goods receipt to the lines and derive the PO's new status. Full fulfilment (every line's
// cumulative qtyReceived >= qtyOrdered) AUTO-CLOSES the PO → 'closed' (the terminal state); anything
// short stays 'partially_received' (still receivable, and short-closable by a stock manager). Callers
// stamp the close-out audit fields (closeReason 'fully_received', closedBy/At) when they see 'closed'.
export function applyReceipt(
  lines: { qtyOrdered: number; qtyReceived: number }[],
  received: Record<number, number>,
): { lines: { qtyOrdered: number; qtyReceived: number }[]; status: 'partially_received' | 'closed' } {
  const next = lines.map((l, i) => ({
    qtyOrdered: l.qtyOrdered,
    qtyReceived: l.qtyReceived + (received[i] ?? 0),
  }))
  const status = next.every(l => l.qtyReceived >= l.qtyOrdered) ? 'closed' : 'partially_received'
  return { lines: next, status }
}

// Indices whose incoming receipt would push qtyReceived above qtyOrdered. Empty ⇒ the receive stays
// within the order. Used to raise a soft over-receipt confirmation (not a hard cap): a vendor may
// legitimately over-ship, so the route allows it with an explicit confirm flag.
export function receiptOverRuns(
  lines: { qtyOrdered: number; qtyReceived: number }[],
  received: Record<number, number>,
): number[] {
  const out: number[] = []
  lines.forEach((l, i) => {
    const add = received[i] ?? 0
    if (add > 0 && l.qtyReceived + add > l.qtyOrdered) out.push(i)
  })
  return out
}

// Which packing-material categories are physically consumed at each packing task.
// Labels (pouch front/back or jar) + printed pouch are coded at seq-22; blank containers (pouch or
// jar) are filled at the fill step. Consumables are never auto-deducted (manual flag only).
// W4: fill/seal/carton merged into packer_box_and_carton — the blank containers are now consumed
// there for new-graph jobs. In-flight jobs still carry a fill task that owns the pouch deduction, so
// the merged card renders in legacy carton-only mode for them (submits no pouch materials) to avoid
// a double deduction. Carton material itself stays untracked.
const TASK_CATEGORIES: Record<string, string[]> = {
  packer_code_all_pouches: ['front_label', 'back_label', 'jar_label', 'printed_pouch'],
  packer_fill_pouches: ['blank_pouch', 'jar'],
  packer_box_and_carton: ['blank_pouch', 'jar'],
}

export function categoriesForTask(taskType: string): string[] {
  return TASK_CATEGORIES[taskType] ?? []
}

// The production stage at which a packing-material category is physically consumed — used to net
// coverage demand by the RIGHT progress count. Labels + printed pouch are deducted at coding (seq-22),
// so their demand must be netted by CODED units, not packed; everything else is consumed at fill/box.
// Netting by the same count that drives the ledger deduction guarantees no double-count against on-hand.
export function consumptionStageForCategory(category: string): 'coded' | 'packed' {
  return TASK_CATEGORIES.packer_code_all_pouches.includes(category) ? 'coded' : 'packed'
}

// Coded-but-unfilled articles after a partial fill. Clamped at 0.
export function leftoverDelta(coded: number, filled: number): number {
  return Math.max(0, coded - filled)
}

// Positive ledger deltas crediting reused (re-dated) leftover articles back to stock.
export function reuseCreditDeltas(
  picked: { materialId: string; qtyPerUnit: number }[], units: number,
): LedgerDelta[] {
  return picked.map(p => ({ materialId: p.materialId, delta: Math.round(p.qtyPerUnit * units) }))
}
