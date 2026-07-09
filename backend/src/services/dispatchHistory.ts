import PoDraft from '../models/PoDraft'
import PoCloseout from '../models/PoCloseout'
import { memberPosFromDraft, dispatchedForPo, computeMlot } from './poCloseout'

export interface DispatchHistoryRow {
  poNumber: string; clientGstin: string; clientName: string | null
  status: 'open' | 'closed'; closeReason: 'all_dispatched' | 'expired' | null
  orderedValue: number; dispatchedValue: number; receivedValue: number | null
  mlotTotal: number | null; grnUploaded: boolean; dispatchTargetDate: string; challanIds: string[]
}

const key = (po: string, gstin: string) => `${po}|||${gstin}`

// One row per member PO across the org. Closed POs read their frozen PoCloseout; open POs derive live.
// Rows are dated, filtered, and sorted by the PO's dispatch TARGET date (falling back to its creation
// date only when a legacy PO has none) — so the date column and the today/yesterday/range filters all
// key off the same thing the user reads.
export async function buildDispatchHistory(orgId: string, from?: Date, to?: Date): Promise<DispatchHistoryRow[]> {
  // NOT .lean() on drafts: memberPosFromDraft (services/poCloseout.ts) calls draft.get(...), which
  // requires a hydrated Mongoose document — matches how every other caller of that helper invokes it.
  const [drafts, closeouts] = await Promise.all([
    PoDraft.find({ orgId, status: { $ne: 'discarded' } }),
    PoCloseout.find({ orgId }).lean(),
  ])
  const closeoutByPo = new Map(closeouts.map(c => [key(c.poNumber as string, c.clientGstin as string), c]))

  // Dedupe member POs (first draft wins), remembering the PO's target date.
  const members = new Map<string, { poNumber: string; clientGstin: string; clientName: string | null; orderedValue: number; targetDate: Date; draftStatus: string }>()
  for (const d of drafts) {
    const targetDate = (d.dispatchTargetDate as Date) ?? (d.createdAt as Date)
    const draftStatus = d.get('status') as string
    for (const m of memberPosFromDraft(d as any)) {
      const k = key(m.poNumber, m.clientGstin)
      if (!members.has(k)) members.set(k, { poNumber: m.poNumber, clientGstin: m.clientGstin, clientName: (d.clientName as string) ?? null, orderedValue: m.orderedValue, targetDate, draftStatus })
    }
  }

  const rows: DispatchHistoryRow[] = []
  for (const m of members.values()) {
    const targetDate = new Date(m.targetDate).toISOString()
    const snap = closeoutByPo.get(key(m.poNumber, m.clientGstin))
    if (snap) {
      rows.push({
        poNumber: m.poNumber, clientGstin: m.clientGstin, clientName: (snap.clientName as string) ?? m.clientName,
        status: 'closed', closeReason: snap.closeReason as 'all_dispatched' | 'expired',
        orderedValue: snap.orderedValue as number, dispatchedValue: snap.dispatchedValue as number,
        receivedValue: (snap.receivedValue as number | null) ?? null, mlotTotal: snap.mlotTotal as number,
        grnUploaded: (snap.receivedValue as number | null) != null,
        dispatchTargetDate: targetDate,
        challanIds: ((snap.challanIds as any[]) ?? []).map(String),
      })
    } else {
      const d = await dispatchedForPo(orgId, m.poNumber, m.clientGstin)
      // A run already marked completed/expired is "closed" (a legacy close, pre-snapshot). For a closed PO
      // MLOT is final, so compute it live (ordered−dispatched + dispatched−received) even without a snapshot.
      // An open PO is still in progress → no MLOT yet (dispatched<ordered just means unfinished).
      const closed = m.draftStatus === 'completed' || m.draftStatus === 'expired'
      const mlotTotal = closed ? computeMlot({ orderedValue: m.orderedValue, dispatchedValue: d.value, receivedValue: d.receivedValue }).mlotTotal : null
      rows.push({
        poNumber: m.poNumber, clientGstin: m.clientGstin, clientName: m.clientName,
        status: closed ? 'closed' : 'open',
        closeReason: m.draftStatus === 'expired' ? 'expired' : m.draftStatus === 'completed' ? 'all_dispatched' : null,
        orderedValue: m.orderedValue, dispatchedValue: d.value, receivedValue: d.receivedValue,
        mlotTotal, grnUploaded: d.receivedValue != null,
        dispatchTargetDate: targetDate,
        challanIds: d.challanIds,
      })
    }
  }

  const filtered = rows.filter(r => {
    const t = new Date(r.dispatchTargetDate).getTime()
    if (from && t < from.getTime()) return false
    if (to && t > to.getTime()) return false
    return true
  })
  return filtered.sort((a, b) => new Date(b.dispatchTargetDate).getTime() - new Date(a.dispatchTargetDate).getTime())
}
