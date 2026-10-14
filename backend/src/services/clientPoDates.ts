import ClientTerms from '../models/ClientTerms'
import { parseDispatchTarget, dispatchDayKey } from './poDates'

// Per-client fixed PO dates. FirstClub's printed dates are not real commitments (its "delivery date" is
// the release date and its expiry sits ~a month out), so a FirstClub Sales Order instead EXPIRES exactly
// six days after the IST day it was created in MFlow, and its dispatch target is that SAME day — not
// one day before, as dueDateFromParsed does for other clients. Tahsin's call, 2026-10-14.
//
// Keyed off ClientTerms.channel === 'firstclub' (every FirstClub GSTIN — Bangalore, Hyderabad — carries
// it), so a new FirstClub entity is covered the moment its terms are tagged.
export const FIRSTCLUB_EXPIRY_DAYS = 6

// Pure: created-day (IST) + 6 days, at the 1:00 PM IST convention every bare PO date uses.
export function firstClubPoDate(createdAt: Date): Date {
  const [y, m, d] = dispatchDayKey(createdAt).split('-').map(Number)
  const day = new Date(Date.UTC(y, m - 1, d + FIRSTCLUB_EXPIRY_DAYS))
  return parseDispatchTarget(day.toISOString().slice(0, 10))
}

export async function isFirstClubClient(orgId: string, clientGstin: string | null | undefined): Promise<boolean> {
  if (!clientGstin) return false
  return !!(await ClientTerms.exists({ orgId, clientGstin, channel: 'firstclub' }))
}

// The fixed date (dispatch target AND expiry) for this client's new Sales Order, or null when the client
// has no fixed rule and the parsed/human-entered dates apply as before.
export async function fixedPoDate(orgId: string, clientGstin: string | null | undefined, createdAt: Date): Promise<Date | null> {
  return (await isFirstClubClient(orgId, clientGstin)) ? firstClubPoDate(createdAt) : null
}
