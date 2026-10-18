import ClientTerms from '../models/ClientTerms'
import { parseDispatchTarget, dispatchDayKey } from './poDates'

// Per-client fixed PO dates — Client Setup → "Dispatch: N days after PO date" (ClientTerms.
// dispatchDaysFromPoDate). When a client has N set, a new Sales Order's dispatch target AND its expiry are
// fixed at the PO's own date + N days, ALWAYS — the dates the PO prints are ignored for that client
// (Tahsin, 2026-10-15; generalises the earlier FirstClub-only "created + 6" rule, whose printed
// "delivery date" is just the release date). Defaults set 2026-10-15: FirstClub 6, Blinkit 7,
// Hyperpure 7, Swiggy 3 (Swiggy = NOICE = Moksh Enterprises, one client). Blank = no rule: parsed / hand-entered dates as before.
//
// "The PO's own date" is the creation date printed on the PO PDF, NOT the day MFlow created the order —
// an emailed PO can sit in the inbound buffer, so MFlow's date lags. MFlow's created day is the fallback
// only when the PDF shows no date (or the order was keyed in by hand), and a PDF date implausibly far
// from MFlow's (a misread year, say) is not trusted either.

export type PoDateBasis = 'po_pdf' | 'mflow_created'
export interface FixedPoDate { date: Date; days: number; basis: PoDateBasis }

const DAY_MS = 24 * 60 * 60 * 1000
// A PO printed more than this before it reached MFlow (or after) is a misread, not a real PO date. Wide on
// purpose: an old PO forwarded late is real (FirstClub POs of 13 Sep reached MFlow on 15 Oct) and must keep
// its own date — falling back to MFlow's day made it look like fresh demand in the planner. A misread year is
// ~365 days off, so it is still caught.
const MAX_PO_DATE_LAG_DAYS = 180

/** Pure: (the PO PDF's date, else the IST day the order was created in MFlow) + days, at 1:00 PM IST. */
export function poDatePlusDays(days: number, poDate: string | null | undefined, createdAt: Date): FixedPoDate {
  const created = dispatchDayKey(createdAt)
  const lag = poDate ? (Date.parse(`${created}T00:00:00Z`) - Date.parse(`${poDate}T00:00:00Z`)) / DAY_MS : NaN
  const usePdf = !!poDate && /^\d{4}-\d{2}-\d{2}$/.test(poDate) && lag >= -1 && lag <= MAX_PO_DATE_LAG_DAYS
  const [y, m, d] = (usePdf ? poDate! : created).split('-').map(Number)
  const day = new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10)
  return { date: parseDispatchTarget(day), days, basis: usePdf ? 'po_pdf' : 'mflow_created' }
}

/** The client's "N days after PO date", or null when it has none. */
export async function clientDispatchDays(orgId: string, clientGstin: string | null | undefined): Promise<number | null> {
  if (!clientGstin) return null
  const t = await ClientTerms.findOne({ orgId, clientGstin }).select('dispatchDaysFromPoDate').lean() as any
  const n = t?.dispatchDaysFromPoDate
  return typeof n === 'number' && Number.isInteger(n) && n >= 0 ? n : null
}

export async function hasFixedPoDate(orgId: string, clientGstin: string | null | undefined): Promise<boolean> {
  return (await clientDispatchDays(orgId, clientGstin)) != null
}

// The fixed date (dispatch target AND expiry) for this client's new Sales Order, or null when the client
// has no rule and the parsed / human-entered dates apply as before.
export async function fixedPoDate(orgId: string, clientGstin: string | null | undefined, poDate: string | null | undefined, createdAt: Date): Promise<FixedPoDate | null> {
  const days = await clientDispatchDays(orgId, clientGstin)
  return days == null ? null : poDatePlusDays(days, poDate, createdAt)
}
