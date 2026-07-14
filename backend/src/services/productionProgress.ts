import { startOfIstDay } from './fgValueReport'

const IST_MS = 5.5 * 60 * 60 * 1000

// Multi-word / camelCase names use the first letter of each of the first two words
// (FirstClub → FC, "First Club" → FC); single-word names use the first two letters
// (Moksh → MO, Zepto → ZE).
function clientInitials(clientName: string): string {
  const name = (clientName || '').trim()
  const words = name.split(/[\s_-]+|(?<=[a-z])(?=[A-Z])/).filter(w => /[A-Za-z]/.test(w))
  const raw = words.length >= 2
    ? words[0][0] + words[1][0]
    : name.replace(/[^A-Za-z]/g, '').slice(0, 2)
  return raw.toUpperCase().padEnd(2, 'X')
}

export function soCode(clientName: string, dispatchDate: Date): string {
  const initials = clientInitials(clientName)
  const ist = new Date(dispatchDate.getTime() + IST_MS)
  const monthLetter = String.fromCharCode(65 + ist.getUTCMonth()) // A=Jan
  const day = String(ist.getUTCDate()).padStart(2, '0')
  return initials + monthLetter + day
}

export interface JobFillInput { targetUnits: number; packSizeGrams: number; milledTotalKg: number; packedTotalKg: number }

export function computeJobFillKg(job: JobFillInput, sievedKg: number, shippedKg: number): { targetKg: number; milledKg: number; sievedKg: number; codedKg: number; labeledKg: number; packedKg: number; shippedKg: number } {
  return {
    targetKg: (job.targetUnits * job.packSizeGrams) / 1000,
    milledKg: job.milledTotalKg,
    sievedKg,
    // coded/labeled are unit-based intermediate pack stages; callers add them from pack tallies.
    codedKg: 0,
    labeledKg: 0,
    packedKg: job.packedTotalKg,
    shippedKg,
  }
}

export function bucketByDispatch(dispatchDate: Date | null, now: Date): 'past' | 'today' | 'future' {
  if (!dispatchDate) return 'future'
  const day = startOfIstDay(dispatchDate).getTime()
  const today = startOfIstDay(now).getTime()
  if (day < today) return 'past'
  if (day === today) return 'today'
  return 'future'
}

// pack size grams → readable ("400g", "1kg", "5kg") to disambiguate same-label SKUs
export function fmtPack(g: number): string {
  if (!g) return ''
  return g % 1000 === 0 ? `${g / 1000}kg` : `${g}g`
}

// product label + pack size → a distinguishable SKU-ish name (e.g. "Sharbati Atta 1kg")
export function skuName(productLabel: string | null | undefined, clientSku: string | null | undefined, packSizeGrams: number): string {
  const label = String(productLabel ?? clientSku ?? 'Line')
  const pack = fmtPack(Number(packSizeGrams ?? 0))
  return pack ? `${label} ${pack}` : label
}
