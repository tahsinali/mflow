import { taxSplit } from './gst'

export type ChallanLineLite = { clientSku: string; batchCode?: string; dispatchedUnits: number; unitSellPrice: number; gstRate: number; po?: string }
export type GrnLineLite = { clientSku: string; batchCode?: string; receivedQty: number; po?: string }

const r2 = (n: number): number => Math.round(n * 100) / 100
// GST-inclusive value of one line (taxable + its tax split). Exported so any other GST-inclusive
// money computation (e.g. the GRN-overview funnel tiles) uses the exact same math, not a re-derived copy.
export function lineValue(units: number, price: number, gstRate: number, mode: 'intra' | 'inter'): number {
  const taxable = units * price
  const t = taxSplit(taxable, gstRate, mode)
  return r2(taxable + t.cgst + t.sgst + t.igst)
}

// Total dispatched (invoiced) value of a challan's lines, GST-inclusive — used by the GRN
// reconciliation list (#5) to show dispatched value before any GRN is uploaded.
export function challanDispatchedValue(lines: ChallanLineLite[], mode: 'intra' | 'inter'): number {
  return r2(lines.reduce((s, ln) => s + lineValue(ln.dispatchedUnits, ln.unitSellPrice, ln.gstRate, mode), 0))
}

export type GrnMatchBy = 'sku' | 'sku_batch'

// Per-client GRN match strategy. Default is strict SKU **+ batch code**. Some clients' GRNs carry
// their OWN lot numbers, which never match our internal batch codes — for them we match on the
// item/SKU code ALONE. NOICE / Moksh + Firstclub both GRN against their own lot numbers, so both are
// SKU-only; anyone else stays strict until their own rules are written.
const SKU_ONLY_GSTINS = new Set<string>([
  '29AAPCM0407K1Z7', // NOICE / Moksh Enterprises
  '29AAGCF0834Q1Z4', // Firstclub Technology — GRNs carry Firstclub lot numbers, not ours
])
export function grnMatchStrategy(clientGstin?: string | null): GrnMatchBy {
  return clientGstin && SKU_ONLY_GSTINS.has(clientGstin) ? 'sku' : 'sku_batch'
}

// Sum received qty across MULTIPLE GRNs before reconciling. A challan for a PO group is receipted by
// several GRNs (one per member PO / partial delivery); reconcile() matches one GRN line per challan
// line, so two GRNs reporting the same SKU must be collapsed into a single summed line first — else
// the second GRN's units are silently dropped. Keyed by the same granularity reconcile matches on:
// SKU-only for sku-only clients, SKU+batch otherwise.
export function aggregateReceived(grnLines: GrnLineLite[], matchBy: GrnMatchBy = 'sku_batch'): GrnLineLite[] {
  const map = new Map<string, GrnLineLite>()
  for (const l of grnLines) {
    // Key includes the GRN's PO so a shared challan's per-PO GRNs stay separate (don't collapse
    // the same SKU across POs — which credited all received to the first PO's line).
    const skuKey = matchBy === 'sku' ? l.clientSku : `${l.clientSku} ${l.batchCode ?? ''}`
    const key = `${skuKey} ${l.po ?? ''}`
    const ex = map.get(key)
    if (ex) ex.receivedQty += l.receivedQty
    else map.set(key, { clientSku: l.clientSku, batchCode: l.batchCode, receivedQty: l.receivedQty, po: l.po })
  }
  return [...map.values()]
}

// Sum dispatched units per SKU(+batch) key BEFORE reconciling a whole PO. A PO shipped in partial loads
// has the same SKU on several challan lines; reconcile() matches ONE received line per dispatched line,
// so the PO's dispatched lines must be collapsed to one-per-key first (mirrors aggregateReceived) — else
// only the first load's line matches and the rest read not_received.
export function aggregateDispatched(lines: ChallanLineLite[], matchBy: GrnMatchBy = 'sku_batch'): ChallanLineLite[] {
  const map = new Map<string, ChallanLineLite>()
  for (const l of lines) {
    const skuKey = matchBy === 'sku' ? l.clientSku : `${l.clientSku} ${l.batchCode ?? ''}`
    const key = `${skuKey} ${l.po ?? ''}`
    const ex = map.get(key)
    if (ex) ex.dispatchedUnits += l.dispatchedUnits
    else map.set(key, { ...l })
  }
  return [...map.values()]
}

// Match GRN lines to challan lines by clientSku (+ batchCode when both present, unless matchBy='sku');
// classify qty + value.
export function reconcile(lines: ChallanLineLite[], grn: GrnLineLite[], mode: 'intra' | 'inter', matchBy: GrnMatchBy = 'sku_batch') {
  const used = new Set<number>()
  const out = lines.map((ln, i) => {
    const ok = (g: GrnLineLite) => g.clientSku === ln.clientSku &&
      (matchBy === 'sku' || !ln.batchCode || !g.batchCode || g.batchCode === ln.batchCode)
    // Prefer a GRN line for THIS exact PO; only fall back to a PO-less (wildcard) GRN when none exists —
    // so a poNumber-less GRN can't greedily grab another PO's line.
    let gi = grn.findIndex((g, j) => !used.has(j) && ok(g) && g.po != null && ln.po != null && g.po === ln.po)
    if (gi < 0) gi = grn.findIndex((g, j) => !used.has(j) && ok(g) && (g.po == null || ln.po == null))
    const received = gi >= 0 ? (used.add(gi), grn[gi].receivedQty) : 0
    let qtyStatus: 'match' | 'short' | 'excess' | 'not_received'
    if (received === 0) qtyStatus = 'not_received'
    else if (received < ln.dispatchedUnits) qtyStatus = 'short'
    else if (received > ln.dispatchedUnits) qtyStatus = 'excess'
    else qtyStatus = 'match'
    const invoicedValue = lineValue(ln.dispatchedUnits, ln.unitSellPrice, ln.gstRate, mode)
    const receivedValue = lineValue(received, ln.unitSellPrice, ln.gstRate, mode)
    return { challanLineIndex: i, dispatchedUnits: ln.dispatchedUnits, receivedUnits: received,
             qtyStatus, invoicedValue, receivedValue, valueVariance: r2(invoicedValue - receivedValue) }
  })
  const totalInvoiced = r2(out.reduce((s, l) => s + l.invoicedValue, 0))
  const totalReceivedValue = r2(out.reduce((s, l) => s + l.receivedValue, 0))
  return { lines: out, totalInvoiced, totalReceivedValue,
           totalValueVariance: r2(totalInvoiced - totalReceivedValue),
           hasDiscrepancy: out.some(l => l.qtyStatus !== 'match') }
}
