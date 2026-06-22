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

// IST (UTC+5:30) calendar day as YYYYMMDD, for the daily counter reset.
function istDayKey(now: Date): string {
  const ist = new Date(now.getTime() + 5.5 * 60 * 60 * 1000)
  return `${ist.getUTCFullYear()}${String(ist.getUTCMonth() + 1).padStart(2, '0')}${String(ist.getUTCDate()).padStart(2, '0')}`
}

// Stable, daily-reset short id like "SH-7" for a new job. Atomic per (org, code, IST day).
export async function assignShortId(orgId: string, variety: string | null | undefined, now: Date = new Date()): Promise<string> {
  const code = varietyCode(variety)
  const key = `shortid:${orgId}:${code}:${istDayKey(now)}`
  const c = await Counter.findOneAndUpdate({ key }, { $inc: { seq: 1 } }, { upsert: true, new: true })
  return `${code}-${c.get('seq')}`
}

// Stable, monotonic lot id like "GRN-WH-001" for a received batch. Atomic per (org, variety code).
// Not daily-reset — lots persist across days. Pads the sequence to 3 digits.
export async function assignLotId(orgId: string, varietyKey: string | null | undefined): Promise<string> {
  const code = varietyCode(varietyKey)
  const key = `lotid:${orgId}:${code}`
  const c = await Counter.findOneAndUpdate({ key }, { $inc: { seq: 1 } }, { upsert: true, new: true })
  return `GRN-${code}-${String(c.get('seq')).padStart(3, '0')}`
}
