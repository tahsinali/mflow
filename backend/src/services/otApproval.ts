import AttendanceDay from '../models/AttendanceDay'
import { notifyOtEvent } from './otApprovalNotify'
import { wageTypeForWorker } from './wages'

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

/**
 * WHO can book overtime at all: daily-wage workers, and nobody else (Shobhit, 2026-08-20).
 *
 * A monthly salary is paid for the month, not for the hours inside it — a salaried employee who
 * stays late is not owed an extra hour's pay, so an hour past their shift is not overtime. Only a
 * daily-wage worker, whose pay is a function of days and hours worked, earns it.
 *
 * Before this gate existed, eligibility was not modelled anywhere: `otBaselineMinutes` compared
 * worked minutes against `dailyHours` for EVERY worker, so the salaried supervisors and the quality
 * manager booked overtime every time they stayed past their shift — 16 unsettled submissions in
 * August 2026 alone, none of which anyone intended to pay. Pinning it to `User.wageType` (via
 * `wageTypeForWorker`, so a worker with no rate typed in yet still resolves) makes the pay model the
 * single switch: re-type someone monthly→daily on Employees and their overtime starts, and back
 * again and it stops.
 *
 * Deliberately NOT retroactive. This decides what is DERIVED and what may be newly SUBMITTED from
 * here on; it never rewrites a day that already has overtime on it. Rows recorded before the gate
 * stay exactly as they are and are settled by a human through the normal queue — which is also why
 * the DECIDE route (routes/payroll.ts POST /ot/:id) is deliberately left ungated: block approval
 * there and those pre-existing rows become undecidable and block the month close forever.
 */
export async function otEligible(orgId: string, userId: string): Promise<boolean> {
  return (await wageTypeForWorker(orgId, userId)) === 'daily'
}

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
  // Fire the approver notification. Defaults TRUE so every existing caller is unchanged.
  //
  // A BULK BACKFILL is the one case where per-row notification is wrong: re-deriving a whole month
  // of off-day overtime submits dozens of days in one pass, and one email per day is a storm that
  // trains approvers to ignore the queue — the same failure `syncPendingOtMinutes` already avoids
  // for punch-driven updates. The backfill tells the operator how many it submitted; telling the
  // approvers is then one message, not thirty.
  notify = true,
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
  if (notify) void notifyOtEvent(orgId, day, 'submitted')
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

/**
 * Reopen an APPROVED day whose punches have since corrected DOWN below what was approved —
 * including all the way to zero, which is the reviewer's own example: approve 180 min, a later punch
 * correction drops derived overtime to 0, and the month would otherwise go on paying for hours the
 * punches no longer show.
 *
 * `withdrawUnsettledOt` only ever touches `pending`/`sent_back` — an approved decision survives a
 * recompute by design, because a settled figure is a human's and a routine recompute must not
 * silently change it. That is right for every case except this one: `recomputeDay` keeps rewriting
 * `otMinutes` for `otSource: 'auto'` days, so nothing else stops an approved figure from outliving
 * the hours it was approved against.
 *
 * Two outcomes depending on where the correction landed:
 *   - otMinutes > 0 — REOPENS to `pending` with the new, lower figure. Reopens rather than silently
 *     clamping: clamping is quieter but changes a paid number after the fact with no one having
 *     agreed to the new figure; reopening puts it back through the same approval a human already
 *     exercised once. Mirrors the design's existing bias (§4) — undecided overtime is never silently
 *     resolved either way.
 *   - otMinutes === 0 — WITHDRAWS the decision entirely (there is nothing left to approve, and a
 *     `pending` row pinned at 0 minutes would be invisible to the approval queue — it filters
 *     `otMinutes > 0` — while contributing nothing to the close-blocker count either, i.e. an inert
 *     row nobody could ever see or clear). The worker/marker are still told, framed as `rejected`
 *     (pays nothing) since that is the closest existing outcome semantically.
 *
 * Atomic and fires AT MOST ONCE per correction: the filter only matches while the day is still
 * `approved` with MORE minutes recorded than are now approved. The first write moves the state off
 * `approved`, so a second recompute at the same or a further-reduced figure lands on the ordinary
 * pending path (`syncPendingOtMinutes`/`withdrawUnsettledOt`, both called right after this by the
 * caller) instead of re-matching this filter and re-mailing the approvers for the same correction.
 *
 * Deliberately not applied to `otSource: 'human'` days — hand-marked minutes are pinned and are never
 * recomputed in the first place (see recomputeDay), so there is nothing here for them to reopen.
 */
export async function reopenApprovedIfReduced(
  orgId: string, userId: string, date: string, otMinutes: number, actorUid: string,
): Promise<any | null> {
  const at = new Date()
  const filter: Record<string, any> = {
    orgId, userId, date,
    // Migration-safe, matching otState()'s fallback: an explicit `state: 'approved'`, OR a
    // pre-workflow row that carries only a terminal `action: 'approved'` and no `state` at all (the
    // pre-branch route wrote exactly that shape). Without the second branch a legacy approved row
    // silently escapes revalidation — a punch correction could drop its derived overtime below what
    // was approved and nothing here would catch it.
    $or: [
      { 'otDecision.state': 'approved' },
      { 'otDecision.state': { $exists: false }, 'otDecision.action': 'approved' },
    ],
    'otDecision.minutes': { $gt: otMinutes },
  }
  // No human name on the history entry — like the auto path of submitOt, this is a recompute
  // reacting to a punch correction, not a person's action.
  const update: Record<string, any> = otMinutes > 0
    ? {
        $set: { 'otDecision.state': 'pending', 'otDecision.minutes': otMinutes },
        $unset: { 'otDecision.action': '' },
        $push: {
          history: {
            event: 'ot_reopened', by: actorUid, byName: '', at,
            note: `Punch correction dropped recorded overtime to ${otMinutes} min, below the approved figure — reopened for re-approval.`,
          },
        },
      }
    : {
        $unset: { otDecision: '' },
        $push: {
          history: {
            event: 'ot_reopened', by: actorUid, byName: '', at,
            note: 'Punch correction removed the recorded overtime entirely — the approved figure no longer had any hours behind it and was withdrawn.',
          },
        },
      }
  const day = await AttendanceDay.findOneAndUpdate(filter, update, { new: true }).lean() as any
  if (!day) return null
  void notifyOtEvent(orgId, day, otMinutes > 0 ? 'submitted' : 'rejected')
  return day
}
