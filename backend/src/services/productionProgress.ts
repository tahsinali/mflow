import { startOfIstDay } from './fgValueReport'

const IST_MS = 5.5 * 60 * 60 * 1000

export function soCode(clientName: string, dispatchDate: Date): string {
  const initials = (clientName || '').replace(/[^A-Za-z]/g, '').slice(0, 2).toUpperCase().padEnd(2, 'X')
  const ist = new Date(dispatchDate.getTime() + IST_MS)
  const monthLetter = String.fromCharCode(65 + ist.getUTCMonth()) // A=Jan
  const day = String(ist.getUTCDate()).padStart(2, '0')
  return initials + monthLetter + day
}

export interface JobFillInput { targetUnits: number; packSizeGrams: number; milledTotalKg: number; packedTotalKg: number }

export function computeJobFillKg(job: JobFillInput, sievedKg: number): { targetKg: number; milledKg: number; sievedKg: number; packedKg: number } {
  return {
    targetKg: (job.targetUnits * job.packSizeGrams) / 1000,
    milledKg: job.milledTotalKg,
    sievedKg,
    packedKg: job.packedTotalKg,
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
