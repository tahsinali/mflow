import PoDraft from '../models/PoDraft'
import ClientSkuMapping from '../models/ClientSkuMapping'
import type { ParsedPoLine } from './poParse'

// A PO line price must be EX-TAX — the invoice treats it as the taxable value and adds GST on top. Some
// clients print both a basic cost and a GST-inclusive "Landing Rate" (Hyperpure: 68.57 vs 72.00 at 5%),
// and the PDF reader does not reliably pick the same column every time. This check does not depend on
// the reader: it compares each line against prices we already hold for the same client + SKU (recent
// POs and the SKU master). If the new price is exactly one of those × (1 + GST), it is the inclusive
// figure, and the ex-tax one is stored instead. A SKU with no history passes through unchanged.

const GST_ROUNDING = 0.02          // the PDF's own rounding of the tax split, in rupees
const HISTORY_DRAFTS = 20          // recent runs for the client to read prices from
const r2 = (n: number) => Math.round(n * 100) / 100

export interface GstPriceFix { clientSku: string; from: number; to: number; gstRate: number }

async function knownPrices(orgId: string, clientGstin: string, skus: string[]): Promise<Map<string, number[]>> {
  const out = new Map<string, number[]>()
  const add = (sku: string, p: unknown) => {
    const n = Number(p)
    if (p == null || !Number.isFinite(n) || n <= 0) return
    const list = out.get(sku) ?? []
    if (!list.some(x => Math.abs(x - n) < 0.005)) list.push(n)
    out.set(sku, list)
  }
  const [drafts, maps] = await Promise.all([
    PoDraft.find({ orgId, clientGstin, 'sourcePos.lines.clientSku': { $in: skus } })
      .sort({ createdAt: -1 }).limit(HISTORY_DRAFTS).select('sourcePos.lines.clientSku sourcePos.lines.unitPrice').lean(),
    ClientSkuMapping.find({ orgId, clientGstin, clientSku: { $in: skus } }).select('clientSku nlc gstRate').lean(),
  ]) as [any[], any[]]
  for (const d of drafts) for (const s of d.sourcePos ?? []) for (const l of s.lines ?? []) add(l.clientSku, l.unitPrice)
  for (const m of maps) add(m.clientSku, m.nlc)
  return out
}

// Pure core, exported for tests: which of `lines` are GST-inclusive given the prices already held.
export function findGstInclusive(lines: ParsedPoLine[], known: Map<string, number[]>): GstPriceFix[] {
  const fixes: GstPriceFix[] = []
  for (const l of lines) {
    const p = l.unitPrice, g = l.gstRate
    if (p == null || !g || g <= 0) continue
    const f = 1 + g / 100
    // Some held price × (1 + GST) equals this one → this is the inclusive figure. Holds even when past
    // reads stored the inclusive price too, as long as one clean ex-tax read exists among them.
    const prior = known.get(l.clientSku) ?? []
    if (prior.some(x => Math.abs(x * f - p) <= GST_ROUNDING)) fixes.push({ clientSku: l.clientSku, from: p, to: r2(p / f), gstRate: g })
  }
  return fixes
}

/** Rewrites GST-inclusive unit prices on `lines` in place to ex-tax; returns what it changed. */
export async function normalizeGstInclusivePrices(orgId: string, clientGstin: string | null | undefined, lines: ParsedPoLine[]): Promise<GstPriceFix[]> {
  if (!clientGstin || !lines?.length) return []
  const skus = [...new Set(lines.map(l => l.clientSku).filter(Boolean))]
  const fixes = findGstInclusive(lines, await knownPrices(orgId, clientGstin, skus))
  if (!fixes.length) return []
  const bySku = new Map(fixes.map(f => [f.clientSku, f]))
  for (const l of lines) { const f = bySku.get(l.clientSku); if (f && l.unitPrice === f.from) { l.unitPrice = f.to; l.gstInclusiveRead = f.from } }
  console.info('[po-price-gst] GST-inclusive prices stored ex-tax', { orgId, clientGstin, fixes })
  return fixes
}
