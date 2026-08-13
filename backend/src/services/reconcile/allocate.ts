import type { ReconcileWriteOff } from './types'

export interface FefoLot { lotId: string; label: string; remaining: number; expiresAt: Date | null; expired: boolean }

const round3 = (n: number) => Math.round(n * 1000) / 1000

// Allocate a positive shrink `gap` across lots ALREADY sorted FEFO (caller's responsibility).
// Never drives a lot negative. Returns per-lot write-offs + the residual the lots couldn't absorb.
export function allocateShrink(gap: number, lotsFefo: FefoLot[]): { writeOffs: ReconcileWriteOff[]; residual: number } {
  const writeOffs: ReconcileWriteOff[] = []
  let need = Math.max(0, gap)
  for (const l of lotsFefo) {
    if (need <= 0.0001) break
    const take = Math.min(Math.max(0, l.remaining), need)
    if (take <= 0.0001) continue
    writeOffs.push({ lotId: l.lotId, label: l.label, qty: round3(take), expired: l.expired })
    need -= take
  }
  return { writeOffs, residual: round3(Math.max(0, need)) }
}
