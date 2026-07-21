import User from '../models/User'

// Resolve alert recipients by ROLE rather than by a hand-maintained address list.
//
// The older pattern (settings.poNotifyEmails, settings.financeNotifyEmails) needs someone to remember
// to edit a list whenever staff change. Addressing a role instead means a new quality manager starts
// receiving quality alerts the moment they are given the role, and a departing one stops — no list to
// forget. Prefer this for any new alert.

/** Distinct, lowercased emails of every active user holding ANY of these roles in the org. */
export async function emailsForRoles(orgId: string, roles: string[]): Promise<string[]> {
  if (!roles.length) return []
  // `roles` is a typed enum array on the model; callers pass plain strings, so widen at the boundary.
  const users = await User.find({ orgId, roles: { $in: roles as never[] } }).select('email').lean()
  const seen = new Set<string>()
  for (const u of users as any[]) {
    const e = String(u.email ?? '').trim().toLowerCase()
    // A user row without a usable address is skipped rather than producing a broken send.
    if (e && e.includes('@')) seen.add(e)
  }
  return [...seen]
}

/** Distinct, lowercased emails for specific people (by Firebase uid). Companion to emailsForRoles,
 *  for alerts addressed to the individual who owns a task rather than to a whole role. */
export async function emailsForUids(orgId: string, uids: (string | undefined | null)[]): Promise<string[]> {
  const clean = uids.filter((u): u is string => !!u)
  if (!clean.length) return []
  const users = await User.find({ orgId, firebaseUid: { $in: clean } }).select('email').lean()
  const seen = new Set<string>()
  for (const u of users as any[]) {
    const e = String(u.email ?? '').trim().toLowerCase()
    if (e && e.includes('@')) seen.add(e)
  }
  return [...seen]
}
