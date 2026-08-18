import AttendanceDay from '../models/AttendanceDay'
import { notifyOtEvent } from './otApprovalNotify'

// The overtime approval state machine (design §4).
//
// Overtime has two sources — derived from punches, or typed in by hand — and NEITHER is auto-paid.
// Both enter the same `pending` state, fire the same approval email, and only reach a payout once an
// approver has approved them. `pending` and `sent_back` block month close; `approved` and `rejected`
// are settled.
//
// Everything that asks "what state is this day's overtime in" comes through `otState` below. It is
// the ONE place the migration rule lives: rows written before this workflow existed carry a terminal
// `otDecision.action` and no `state`, and must read as that action rather than as unsubmitted.

export type OtState = 'none' | 'pending' | 'sent_back' | 'approved' | 'rejected'

export interface OtDayLike {
  otMinutes?: number
  otDecision?: {
    state?: string | null
    action?: string | null
    minutes?: number
    submittedBy?: string
    submittedByName?: string
    sendBackReason?: string
  } | null
}

/**
 * What state a day's overtime is actually in.
 *
 * Migration rule (design §4 / plan 5.6): a missing `state` reads as its terminal `action`, so a
 * legacy approved/rejected row stays settled and does not reappear in the queue or block close. A
 * day with recorded minutes and no decision at all — legacy or brand new — reads `pending`, which is
 * exactly what the old `'otDecision.at': { $exists: false }` check meant.
 */
export function otState(d: OtDayLike | null | undefined): OtState {
  const dec = d?.otDecision
  const s = (dec?.state || dec?.action || null) as OtState | null
  if (s) return s
  return (d?.otMinutes ?? 0) > 0 ? 'pending' : 'none'
}

/** Approved minutes that actually reach a payout. Anything unsettled or rejected pays nothing. */
export const approvedOtMinutes = (d: OtDayLike | null | undefined): number =>
  otState(d) === 'approved' ? (d?.otDecision?.minutes ?? 0) : 0

/**
 * Mongo `$or` fragment for "this day's overtime is NOT settled" — the close blocker.
 *
 * Two branches, and both are needed: an explicit pending/sent_back state, OR no decision at all
 * (neither `state` nor `action`), which is the pre-workflow row shape. A legacy row carrying only
 * `action: 'approved'` matches neither branch, so it stays settled. Combine with
 * `otMinutes: { $gt: 0 }` — a day with no overtime has nothing to settle.
 */
export const OT_UNSETTLED_OR: Record<string, any>[] = [
  { 'otDecision.state': { $in: ['pending', 'sent_back'] } },
  { 'otDecision.state': { $exists: false }, 'otDecision.action': { $exists: false } },
]

export interface Actor { uid: string; name: string }

/**
 * Raise the `pending` submission for a day whose overtime has settled, ONCE.
 *
 * The email-storm trap (design §4): `recomputeDay` runs on every punch event, so a naive "email when
 * otMinutes > 0" fires on every mid-shift punch and re-fires as the minutes tick up. Two things stop
 * that here:
 *
 *   1. SETTLE-TRIGGERED. The caller only reaches this once the day has a closing punch-out (or on a
 *      hand-mark). A day still open books no overtime anyway — its open session contributes no
 *      worked minutes — so an open day cannot get this far.
 *   2. IDEMPOTENT, ATOMICALLY. The filter demands that NO decision exists yet. Two recomputes racing
 *      for the same settle event (POST /mark calls recomputeAround twice; two punches can land in
 *      the same second) both issue this findOneAndUpdate, but only one can match: the first write
 *      installs `otDecision.state`, and the second's filter no longer matches, returns null, and
 *      sends nothing. The guard is the database's, not a flag in this process.
 *
 * Returns the submitted doc when this call was the one that raised it, else null.
 */
export async function submitOt(
  orgId: string, userId: string, date: string, minutes: number, actor: Actor, source: 'auto' | 'human',
) {
  if (!(minutes > 0)) return null
  const at = new Date()
  const day = await AttendanceDay.findOneAndUpdate(
    {
      orgId, userId, date,
      'otDecision.state': { $exists: false },
      'otDecision.action': { $exists: false },
    },
    {
      $set: {
        otDecision: {
          state: 'pending', minutes, note: '', sendBackReason: '',
          // A punch-derived submission has no human submitter — the send-back then goes to whoever
          // can adjust the minutes, by role. See otApprovalNotify.
          submittedBy: source === 'human' ? actor.uid : undefined,
          submittedByName: source === 'human' ? actor.name : '',
          submittedAt: at,
        },
      },
      $push: {
        history: {
          event: 'ot_submitted', by: actor.uid, byName: actor.name, at,
          note: `${minutes} min · ${source === 'human' ? 'marked' : 'from punches'}`,
        },
      },
    },
    { new: true },
  ).lean() as any
  if (!day) return null
  void notifyOtEvent(orgId, day, 'submitted')
  return day
}

/**
 * Keep an already-pending day's proposed minutes in step with a later punch, SILENTLY.
 *
 * "A later punch that changes the minutes updates the pending amount; it does not re-notify"
 * (design §4). Also covers `sent_back`: the marker fixing the punches is how a sent-back day gets
 * corrected, and it should not re-mail the approver on every punch either — a deliberate re-mark
 * through the OT route is what resubmits.
 */
export async function syncPendingOtMinutes(
  orgId: string, userId: string, date: string, minutes: number,
): Promise<void> {
  await AttendanceDay.updateOne(
    { orgId, userId, date, 'otDecision.state': { $in: ['pending', 'sent_back'] } },
    { $set: { 'otDecision.minutes': minutes } },
  )
}

/**
 * Withdraw an unsettled submission whose overtime has gone away.
 *
 * A punch correction (or a supervisor deleting a stray punch) can take a day that booked overtime
 * back to zero. The design does not name this case; leaving the `pending` row behind would block
 * month close on overtime that no longer exists and that no approver could dispose of — the approval
 * screen only offers minutes to approve. So an unsettled decision on a day with no overtime left is
 * cleared. Deliberately NOT applied to `approved`/`rejected`: a settled decision is a human's, and
 * this is a recompute.
 */
export async function withdrawUnsettledOt(orgId: string, userId: string, date: string): Promise<void> {
  await AttendanceDay.updateOne(
    { orgId, userId, date, 'otDecision.state': { $in: ['pending', 'sent_back'] } },
    { $unset: { otDecision: '' } },
  )
}
