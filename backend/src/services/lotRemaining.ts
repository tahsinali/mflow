import { byFefoKey } from './fefo'
import { isExpired } from './expiry'

export interface LotInput { _id: unknown; expiresAt?: Date | null; createdAt: Date; qcPassed?: boolean; effectiveKg: number }
export interface LotRemaining { _id: unknown; expiresAt: Date | null; expired: boolean; qcPassed: boolean; remaining: number }

// Allocate `consumedKg` across the lots FEFO (soonest-expiry first) → each lot's remaining, in FEFO
// order. The aggregate `consumed` is the authoritative consumption total (packedTotalKg + fill tally +
// blend draws); distributing it oldest-first mirrors how flour is physically drawn, so already-drawn
// old lots net to ~0. Never negative — a lot contributes at most its own effectiveKg.
//
// Consumption is allocated across ALL lots including pending-QC (qcPassed===false) ones. This is benign:
// pending-QC lots are newest (latest/no expiry) so under null-last FEFO they sort last and only absorb
// consumption after qc-passed lots are exhausted. Any drawable over-statement is caught downstream
// by the qc-passed-only draw path.
export function walkLotRemaining(lots: LotInput[], consumedKg: number, now: Date): LotRemaining[] {
  const sorted = [...lots].sort(byFefoKey)
  let need = Math.max(0, consumedKg)
  return sorted.map(l => {
    const avail = Math.max(0, l.effectiveKg)
    const take = Math.min(avail, need)
    need -= take
    return {
      _id: l._id,
      expiresAt: l.expiresAt ?? null,
      expired: isExpired(l.expiresAt, now),
      qcPassed: l.qcPassed !== false,
      remaining: avail - take,
    }
  })
}

// Net expired/drawable split from per-lot remaining. Mirrors computeStock's original buckets: only
// qcPassed (!== false, so pre-W2 lots count) lots contribute; expired → expiredKg, fresh → qcPassedOnHand.
export function splitRemaining(lots: LotInput[], consumedKg: number, now: Date): { qcPassedOnHand: number; expiredKg: number } {
  let qcPassedOnHand = 0, expiredKg = 0
  for (const r of walkLotRemaining(lots, consumedKg, now)) {
    if (!r.qcPassed) continue
    if (r.expired) expiredKg += r.remaining
    else qcPassedOnHand += r.remaining
  }
  return { qcPassedOnHand, expiredKg }
}
