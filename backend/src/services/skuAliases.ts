import ClientSkuMapping from '../models/ClientSkuMapping'

// A client can print a different code for a product it already buys from us under another — Firstclub's Gud Thekua
// is SKU2640112108 on the PO and our dispatch but SKU2650125872 on a GRN (2026-12-15). Both codes map to one ourSku,
// so a GRN line whose code isn't on the dispatch, but shares its ourSku with exactly one dispatched code, IS that
// line: matched as received, not a short plus a stray extra. Gud thekua is gud thekua.
//
// Only ever renames a GRN code that the dispatch doesn't carry, and only to a single unambiguous dispatched code —
// two dispatched codes on one ourSku (a 1 kg and a 5 kg would never share one, but a duplicate listing might) leave
// the GRN code as printed.

export type SkuAliasIndex = Map<string, Map<string, string>>   // clientGstin → clientSku → ourSku

export async function loadSkuAliasIndex(orgId: string, gstins?: string[]): Promise<SkuAliasIndex> {
  const q: Record<string, unknown> = { orgId, ourSku: { $nin: [null, ''] } }
  if (gstins) q.clientGstin = { $in: [...new Set(gstins.filter(Boolean))] }
  const rows = await ClientSkuMapping.find(q).select('clientGstin clientSku ourSku').lean() as any[]
  const idx: SkuAliasIndex = new Map()
  for (const r of rows) {
    const m = idx.get(r.clientGstin) ?? new Map<string, string>()
    m.set(r.clientSku, r.ourSku)
    idx.set(r.clientGstin, m)
  }
  return idx
}

// PURE: the dispatched code a GRN's code stands for, else the GRN's code unchanged.
export function aliasGrnSku(idx: SkuAliasIndex, clientGstin: string, grnSku: string, dispatched: Set<string>): string {
  if (dispatched.has(grnSku)) return grnSku
  const m = idx.get(clientGstin)
  const ours = m?.get(grnSku)
  if (!ours) return grnSku
  const hits = [...dispatched].filter(d => m!.get(d) === ours)
  return hits.length === 1 ? hits[0] : grnSku
}
