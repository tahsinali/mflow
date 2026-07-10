import Counter from '../models/Counter'

const VARIETY_CODE: Record<string, string> = {
  sharbati: 'SH', sooji: 'SO', multigrain: 'MG', maida: 'MD', 'mp-wheat': 'MP',
  ragi: 'RG', bajra: 'BJ', besan: 'BS', jowar: 'JW', khapli: 'KH', wheat: 'WH',
  'foxtail-millet': 'FM', 'barnyard-millet': 'BM',
}

// 2-char code: explicit map for the known set, else first two alnum chars (upper), else "GN".
export function varietyCode(variety?: string | null): string {
  if (!variety) return 'GN'
  const v = variety.toLowerCase()
  if (VARIETY_CODE[v]) return VARIETY_CODE[v]
  const letters = v.replace(/[^a-z0-9]/g, '')
  return (letters.slice(0, 2) || 'GN').toUpperCase()
}

const SHORTID_CYCLE = 99 // codes run 1..99 then wrap; 98 numbers of gap before a number is reused.

// Short id like "SH-7" for a new job. Atomic per (org, variety code); the number cycles 1..99 and wraps
// back to 1 (no time-based reset). At the mill's throughput 98 numbers is a long gap, so by the time a
// number comes round again the earlier job of that number is long dispatched — reuse collisions vanish
// in practice while codes stay short for the floor. `now` is accepted for signature stability, unused.
export async function assignShortId(orgId: string, variety: string | null | undefined, _now: Date = new Date()): Promise<string> {
  const code = varietyCode(variety)
  const key = `shortid:${orgId}:${code}`
  const c = await Counter.findOneAndUpdate({ key }, { $inc: { seq: 1 } }, { upsert: true, new: true })
  const n = ((Number(c.get('seq')) - 1) % SHORTID_CYCLE) + 1
  return `${code}-${n}`
}

// A makeup/remainder child's code suffixes its parent's: SH-24 -> SH-24a -> SH-24b, keeping the whole
// lineage under one number. Pure — each job spawns at most one makeup, so the chain is linear. Only
// trailing lowercase letters are treated as the suffix, so the uppercase variety code is never touched.
export function childShortId(parentShortId: string): string {
  const m = parentShortId.match(/^(.*?)([a-z]*)$/)
  const base = m?.[1] ?? parentShortId
  const suffix = m?.[2] ?? ''
  if (!suffix) return base + 'a'
  const last = suffix[suffix.length - 1]
  if (last === 'z') return base + suffix + 'a'                                        // …z -> …za
  return base + suffix.slice(0, -1) + String.fromCharCode(last.charCodeAt(0) + 1)     // …a -> …b
}

// Stable, monotonic lot id like "GRN-WH-001" for a received batch. Atomic per (org, variety code).
// Not daily-reset — lots persist across days. Pads the sequence to 3 digits.
export async function assignLotId(orgId: string, varietyKey: string | null | undefined): Promise<string> {
  const code = varietyCode(varietyKey)
  const key = `lotid:${orgId}:${code}`
  const c = await Counter.findOneAndUpdate({ key }, { $inc: { seq: 1 } }, { upsert: true, new: true })
  return `GRN-${code}-${String(c.get('seq')).padStart(3, '0')}`
}
