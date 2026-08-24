import { determineLine } from './skuDetermination'
import { monthLetter } from './batchCode'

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

// One member PO's RAW parsed lines, kept verbatim on sourcePos for the later dispatch split.
export function rawLine(l: any) {
  return { clientSku: l.clientSku, description: l.description, qty: l.qty, unitPrice: l.unitPrice ?? null, hsn: l.hsn ?? undefined, gstRate: l.gstRate ?? null }
}

// The run's display name: every member PO number joined ("PO-A + PO-B + PO-C"). A run-of-one keeps its
// single number. Per-PO numbers survive on sourcePos for the dispatch split + GRN match — label only.
export function runPoNumber(sourcePos: { poNumber?: string | null }[]): string | undefined {
  const nums = sourcePos.map(s => s.poNumber).filter(Boolean) as string[]
  return nums.length ? nums.join(' + ') : undefined
}

// Cosmetic tracking label for a combined run — {ClientShortName}_{MonthLetter}_{DD}, e.g. "Firstclub_H_24"
// for an August 24 dispatch target. NOT the identity field: poNumber (runPoNumber above) stays the real
// client PO number(s), since GRN matching/dedup key off that — this is purely a human-facing grouping
// label, set only once a run actually combines 2+ POs. Falls back to the full client name (whitespace
// stripped) when no short name is set in Settings → Client Setup.
export function computeRunLabel(clientShortName: string | null | undefined, clientName: string | null | undefined, dispatchTargetDate: Date): string {
  const base = (clientShortName || clientName || 'Client').trim().replace(/\s+/g, '') || 'Client'
  const day = String(dispatchTargetDate.getDate()).padStart(2, '0')
  return `${base}_${monthLetter(dispatchTargetDate.getMonth() + 1)}_${day}`
}

// Each UNKNOWN sku costs one Claude call inside determineLine. Resolving one-at-a-time made a first PO
// from a new client (every line unknown) take ~3s × lineCount — an 18-line PO blew past the 60s
// Firebase Hosting rewrite timeout. Resolve with bounded concurrency instead (wall-clock ~lineCount/6
// calls); bounded (not unbounded Promise.all) to stay clear of Anthropic rate limits on a large PO.
const SKU_RESOLVE_CONCURRENCY = 6

// Resolve aggregated raw lines into determined production lines (the run's top-level `lines`). Order is
// preserved — workers write into their own slot, never push. Shared by the upload route and the
// inbound-email automation so both classify SKUs identically.
export async function determineLines(orgId: string, clientGstin: string, clientName: string, aggregated: any[]) {
  const lines = new Array(aggregated.length)
  let cursor = 0
  const worker = async () => {
    for (let i = cursor++; i < aggregated.length; i = cursor++) {
      const l = aggregated[i]
      // description can be absent on a stored/merged raw line — proposeMapping's parsers assume a string.
      const { mapping, isNew } = await determineLine(orgId, clientGstin, clientName, l.clientSku, l.description ?? '')
      lines[i] = {
        clientSku: l.clientSku, description: l.description, qty: l.qty, unitPrice: l.unitPrice ?? null, hsn: l.hsn ?? undefined, gstRate: l.gstRate ?? null,
        grainVariety: mapping.get('grainVariety'),
        productLabel: mapping.get('productLabel'),
        packSizeGrams: mapping.get('packSizeGrams'),
        packForm: mapping.get('packForm'),
        productionMode: mapping.get('productionMode'),
        mappingId: mapping._id,
        isNewSku: isNew,
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(SKU_RESOLVE_CONCURRENCY, aggregated.length) }, worker))
  return lines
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
