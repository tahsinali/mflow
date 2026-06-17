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
  const need = par - onHand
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

export function applyReceipt(
  lines: { qtyOrdered: number; qtyReceived: number }[],
  received: Record<number, number>,
): { lines: { qtyOrdered: number; qtyReceived: number }[]; status: 'partially_received' | 'received' } {
  const next = lines.map((l, i) => ({
    qtyOrdered: l.qtyOrdered,
    qtyReceived: l.qtyReceived + (received[i] ?? 0),
  }))
  const status = next.every(l => l.qtyReceived >= l.qtyOrdered) ? 'received' : 'partially_received'
  return { lines: next, status }
}
