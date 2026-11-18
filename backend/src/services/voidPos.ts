import PoCloseout from '../models/PoCloseout'

// A PO closed as "Client cancelled" or "Duplicate / entered by mistake" was never an order (Tahsin 2026-11-18): it
// must not cloud production targets — demand, ordered, owed and fill numbers, forecasts — the moment it is closed that
// way, with nothing to fix by hand. Records of closed POs (Dispatch History, the Open PO book's recently-closed list,
// the PO archive) still show it: "otherwise they don't bother me".
// The PoCloseout row stays as the record of who closed it and why; reopening the PO brings it straight back, because
// nothing is changed on the run itself. A run (PoDraft) can hold several POs: only the void ones drop out of it, and a
// run whose POs are all void drops out whole.
//
// EVERY reader of client POs (PoDraft) for demand, dispatch, tracking or reporting goes through this. Read-only
// callers only: applyVoid trims runs in memory and must never be followed by a save. A caller must load poNumber,
// clientGstin, sourcePos.poNumber, sourcePos.clientGstin (and sourcePos.lines.clientSku/qty if it reads `lines`), or a
// void PO can't be told apart. Not for ingestion, dedup, expiry, close or dispatch writes: those must see every PO.
export const VOID_REASON_CODES = ['client_cancelled', 'duplicate'] as const

const keyOf = (poNumber: unknown, clientGstin: unknown) => `${String(poNumber ?? '')}|||${String(clientGstin ?? '')}`
const field = (d: any, k: string) => (typeof d?.get === 'function' ? d.get(k) : d?.[k])

export interface VoidPos { has: (poNumber: string, clientGstin: string) => boolean; size: number }

export async function loadVoidPos(orgId: string): Promise<VoidPos> {
  const rows = await PoCloseout.find({ orgId, reasonCode: { $in: [...VOID_REASON_CODES] } }).select('poNumber clientGstin').lean() as any[]
  const set = new Set(rows.map(r => keyOf(r.poNumber, r.clientGstin)))
  return { has: (p, g) => set.has(keyOf(p, g)), size: set.size }
}

/** The run's member POs ({poNumber, clientGstin}); a single-PO run without sourcePos is its own member. */
function members(d: any): { poNumber: string; clientGstin: string; lines: any[] }[] {
  const gstin = String(field(d, 'clientGstin') ?? '')
  const sps = (field(d, 'sourcePos') as any[] | undefined) ?? []
  if (sps.length) return sps.map(sp => ({ poNumber: String(sp.poNumber ?? ''), clientGstin: String(sp.clientGstin ?? gstin), lines: sp.lines ?? [] }))
  return [{ poNumber: String(field(d, 'poNumber') ?? ''), clientGstin: gstin, lines: (field(d, 'lines') as any[]) ?? [] }]
}

/** True when every PO in the run is void. */
export function isWhollyVoid(d: any, v: VoidPos): boolean {
  if (!v.size) return false
  const ms = members(d).filter(m => m.poNumber)
  return ms.length > 0 && ms.every(m => v.has(m.poNumber, m.clientGstin))
}

/**
 * Leaves out the runs whose POs are all void, and trims the void POs out of the rest (in memory): their sourcePos entry
 * goes, and the run's aggregated `lines` are re-summed from the POs left (each determined line keeps its other fields;
 * a line nothing is left of goes). Runs with no void PO come back untouched.
 */
export function applyVoid<T>(drafts: T[], v: VoidPos): T[] {
  if (!v.size) return drafts
  const out: T[] = []
  for (const d of drafts) {
    const ms = members(d)
    const dead = ms.filter(m => m.poNumber && v.has(m.poNumber, m.clientGstin))
    if (!dead.length) { out.push(d); continue }
    if (dead.length === ms.filter(m => m.poNumber).length) continue
    const live = ms.filter(m => !dead.includes(m))
    const sps = ((field(d, 'sourcePos') as any[]) ?? []).filter(sp => !v.has(String(sp.poNumber ?? ''), String(sp.clientGstin ?? field(d, 'clientGstin') ?? '')))
    const set = (k: string, val: unknown) => { if (typeof (d as any).set === 'function') (d as any).set(k, val); else (d as any)[k] = val }
    set('sourcePos', sps)
    // Re-sum the run's lines from the POs left — only when the caller loaded each PO's lines (a real PO always has
    // some, so an empty list means they were not selected; then the run's lines are left as they are).
    if (ms.every(m => m.lines.length > 0)) {
      const qty = new Map<string, number>()
      for (const m of live) for (const l of m.lines) qty.set(String(l.clientSku), (qty.get(String(l.clientSku)) ?? 0) + (Number(l.qty) || 0))
      set('lines', ((field(d, 'lines') as any[]) ?? [])
        .map(l => ({ ...(typeof l?.toObject === 'function' ? l.toObject() : l), qty: qty.get(String(l.clientSku)) ?? 0 }))
        .filter(l => l.qty > 0))
    }
    out.push(d)
  }
  return out
}

/** Read the void POs and apply them in one step. */
export async function withoutVoid<T>(orgId: string, drafts: T[]): Promise<T[]> {
  if (!drafts.length) return drafts
  return applyVoid(drafts, await loadVoidPos(orgId))
}
