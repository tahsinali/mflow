import { taxSplit } from './gst'

export type ChallanLineLite = { clientSku: string; batchCode?: string; dispatchedUnits: number; unitSellPrice: number; gstRate: number }
export type GrnLineLite = { clientSku: string; batchCode?: string; receivedQty: number }

const r2 = (n: number): number => Math.round(n * 100) / 100
function lineValue(units: number, price: number, gstRate: number, mode: 'intra' | 'inter'): number {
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
// item/SKU code ALONE. NOICE / Moksh (GSTIN 29AAPCM0407K1Z7) is SKU-only; FirstClub & others stay
// strict until their own rules are written.
const SKU_ONLY_GSTINS = new Set<string>(['29AAPCM0407K1Z7']) // NOICE / Moksh Enterprises
export function grnMatchStrategy(clientGstin?: string | null): GrnMatchBy {
  return clientGstin && SKU_ONLY_GSTINS.has(clientGstin) ? 'sku' : 'sku_batch'
}

// Match GRN lines to challan lines by clientSku (+ batchCode when both present, unless matchBy='sku');
// classify qty + value.
export function reconcile(lines: ChallanLineLite[], grn: GrnLineLite[], mode: 'intra' | 'inter', matchBy: GrnMatchBy = 'sku_batch') {
  const used = new Set<number>()
  const out = lines.map((ln, i) => {
    const gi = grn.findIndex((g, j) => !used.has(j) && g.clientSku === ln.clientSku &&
      (matchBy === 'sku' || !ln.batchCode || !g.batchCode || g.batchCode === ln.batchCode))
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
