// A "run" groups one or more uploaded POs that share a client (clientGstin) and dispatch date, so the
// floor produces their combined quantity ONCE instead of duplicating milling/packing per PO. NOICE
// sends two POs a day (same SKUs, two warehouses) — aggregating them here is what collapses the
// double work. Per-PO line detail is kept in PoDraft.sourcePos for the later dispatch split.

export interface AggLine {
  clientSku: string
  qty: number
  [key: string]: unknown
}

/**
 * Merge member POs' lines into one production line-set: grouped by clientSku, quantities summed.
 * Non-qty fields (mapping, price, pack size) are taken from the first occurrence — within a run the
 * client is fixed, so the same clientSku resolves to the same product/mapping/price across POs.
 */
export function aggregatePoLines(sourcePos: { lines: AggLine[] }[]): AggLine[] {
  const bySku = new Map<string, AggLine>()
  for (const po of sourcePos) {
    for (const line of po.lines ?? []) {
      const existing = bySku.get(line.clientSku)
      if (existing) existing.qty += line.qty
      else bySku.set(line.clientSku, { ...line })
    }
  }
  return [...bySku.values()]
}

export interface SourcePo { poNumber?: string; clientGstin?: string; lines: AggLine[] }
export interface SkuAllocation { poNumber?: string; clientGstin?: string; units: number }

/**
 * How one aggregated SKU's units split back across the run's member POs — the provenance an
 * aggregated job carries so dispatch can later cut one challan per warehouse/PO and GRN can match.
 * Only POs that actually order the SKU contribute, in run order.
 */
export function allocationsForSku(clientSku: string, sourcePos: SourcePo[]): SkuAllocation[] {
  const out: SkuAllocation[] = []
  for (const po of sourcePos) {
    const units = (po.lines ?? []).filter(l => l.clientSku === clientSku).reduce((s, l) => s + l.qty, 0)
    if (units > 0) out.push({ poNumber: po.poNumber, clientGstin: po.clientGstin, units })
  }
  return out
}
