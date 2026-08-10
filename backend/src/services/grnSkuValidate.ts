import type { ParsedGrnLine } from './grnParse'

// Levenshtein edit distance over two short strings (SKU codes). Iterative two-row DP — no allocation
// per cell, fine for the handful of comparisons a GRN needs. Case is normalised by the caller.
export function editDistance(a: string, b: string): number {
  const m = a.length, n = b.length
  if (m === 0) return n
  if (n === 0) return m
  let prev = Array.from({ length: n + 1 }, (_, j) => j)
  let curr = new Array<number>(n + 1)
  for (let i = 1; i <= m; i++) {
    curr[0] = i
    for (let j = 1; j <= n; j++) {
      const cost = a.charCodeAt(i - 1) === b.charCodeAt(j - 1) ? 0 : 1
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost)
    }
    ;[prev, curr] = [curr, prev]
  }
  return prev[n]
}

export interface UnknownSku { clientSku: string; suggestion: string | null; distance: number | null }
export interface GrnSkuCheck { ok: boolean; unknown: UnknownSku[] }

// Validate each parsed GRN line's SKU against the client's KNOWN SKU universe (ClientSkuMapping). A GRN
// SKU that isn't a real code for this client is almost certainly an LLM mis-read (e.g. Haiku returning
// "78LCL" for "783207") — the caller should HOLD the GRN for human review rather than trust a garbled
// code that would silently reconcile to "not received". We do NOT auto-correct: a nearest-known
// `suggestion` is a hint for the reviewer only, never applied to the parsed data. Membership + distance
// are case-insensitive. An empty known set means we can't judge → treat as ok (never block on missing
// master data). Duplicate unknown SKUs are collapsed to one entry.
export function checkGrnSkus(lines: ParsedGrnLine[], knownSkus: string[]): GrnSkuCheck {
  if (!knownSkus.length) return { ok: true, unknown: [] }
  const knownUpper = new Set(knownSkus.map(s => s.toUpperCase()))
  const seen = new Set<string>()
  const unknown: UnknownSku[] = []
  for (const l of lines) {
    const sku = String(l.clientSku ?? '')
    const up = sku.toUpperCase()
    if (!sku || knownUpper.has(up) || seen.has(up)) continue
    seen.add(up)
    let suggestion: string | null = null
    let best = Infinity
    for (const k of knownSkus) {
      const d = editDistance(up, k.toUpperCase())
      if (d < best) { best = d; suggestion = k }
    }
    unknown.push({ clientSku: sku, suggestion, distance: suggestion ? best : null })
  }
  return { ok: unknown.length === 0, unknown }
}
