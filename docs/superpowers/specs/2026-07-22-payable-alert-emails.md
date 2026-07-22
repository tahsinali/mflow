# Payable Alert Emails — requirement brief

**Date:** 2026-07-22
**Status:** Brief — awaiting brainstorm/plan in the `payable-alert-emails` worktree session
**Owner:** Tahsin Ali
**Branch/worktree:** `feat/payable-alert-emails` / `~/code/mflow-payable-alert-emails`

## What Tahsin asked for (verbatim intent)

> "I need a **direct email, not digest**, that alerts **a day before, then on the day**, any particular payment is due."

A **per-payment** email alert (one email per due payable, NOT the existing aggregated cash digest), fired on two milestones per payable:

- **T-1** — one day before the payable's due date
- **T-0** — on the due date itself

## Recipients (decided)

**Internal only** — this is a "pay this vendor" heads-up, not a vendor-facing notice.
- Plant-manager recipients (today: org `settings.financeNotifyEmails`), **plus**
- `accounting@millstory.in`

₹-bearing → internal / plant-manager scope per [[mflow_rupee_visibility_gating]]. **No vendor emails** (this feature does NOT touch the inert `Vendor.billingEmail`/`sendReminders` fields — those were for a separate outward-notice idea).

## What already exists (reuse, don't rebuild)

- **`backend/src/services/financeDigest.ts`** — the daily aggregate cash digest. Already computes payables due/overdue with due dates. This new alert is a **sibling**, not a modification of the digest. Mirror its patterns (IST day boundary via `istStartOfDay`, `sendResendEmail`, `dedupeEmails`, best-effort/no-op without `RESEND_API_KEY`).
- **`AccountEntry`** model — `type:'payable'`, `status:'open'`, `dueDate`, `amount`, `party`, `source.ref`. Due date is stamped as PO `receivedAt` + vendor `paymentTermsDays` (see `services/accountEntries.ts`). Query scope: open payables with a non-null `dueDate`.
- **`services/email.ts`** — `sendResendEmail`, `rupees`, `esc`.
- **Cron pattern** — Cloud Scheduler hits an HTTP route (e.g. `accounts.ts:108` `financeSweepAllOrgs` = `finance-digest-daily`). This alert needs a daily sweep too.

## Open design decisions (resolve during brainstorm — do NOT assume)

1. **`accounting@millstory.in` — how is it configured?** Do NOT hardcode a `millstory.in` address into multi-org code. Options: (a) a new org setting `payableAlertEmails[]` (recommended), (b) just add it to `financeNotifyEmails` and reuse that list, (c) per-vendor override. Pick one; if reusing `financeNotifyEmails`, note that couples this alert's recipients to the digest's.
2. **Idempotency — each milestone fires once per payable.** Need to record which alerts were sent. Suggested: add to `AccountEntry` a field like `dueAlerts: { dayBefore?: Date; dayOf?: Date }` (or a `sentMilestones: string[]`). The daily sweep selects payables where the milestone is due and not yet recorded, sends, then stamps. Distinct from the digest's existing `lastReminderAt`/`reminderCount` (which is the client-dunning anti-spam clock — don't overload it).
3. **One email per payment vs one per recipient per day.** Tahsin said "direct, not digest" + "any particular payment" → default to **one email per payable per milestone**. Flag the volume trade-off (N payables due tomorrow = N emails). If it gets noisy, a per-day "these N payments are due" is the fallback — but that's the digest they explicitly didn't want, so keep per-payment unless Tahsin revisits.
4. **Overdue behavior.** "a day before then on the day" implies alerts **stop at T-0** — no ongoing overdue chasing (the digest already carries an `overdueOut` section). Confirm: no T+1, T+2… reminders.
5. **Cadence & cron.** New daily sweep. Decide: piggyback the existing `finance-digest-daily` cron (one endpoint does both) or a separate `payable-alert-daily` cron. Day boundary in IST. A payable due "tomorrow" and one due "today" are both caught by a single daily run if the T-1 and T-0 selects both run each day.
6. **Timezone / send time.** Align with existing IST-based sweeps (digest runs ~08:30 IST per prior notes). One run/day is enough to cover both T-1 and T-0.
7. **Weekend/holiday shifting** — assume out of scope (send on the calendar day) unless Tahsin says otherwise.

## Suggested shape (starting point, not binding)

- New `services/payableAlerts.ts` with a pure `selectDueAlerts(entries, now)` → `{ entry, milestone: 'day_before'|'day_of' }[]` (unit-testable, injected `now`), plus `payableAlertContent(entry)` (pure) and a `payableAlertSweep(orgId, now)` that sends + stamps idempotency.
- HTTP trigger route + Cloud Scheduler job.
- Tests mirror `financeDigest`'s pure-function tests (day-boundary edge cases: due today, due tomorrow, due in 2 days, overdue, already-alerted).

## Definition of done

- A payable due tomorrow triggers exactly one email at the next daily run; the same payable triggers exactly one more on its due date; never a third.
- Emails go to plant-manager recipients + `accounting@millstory.in`, name the vendor / amount / due date / PO ref, and are ₹-gated internal-only.
- No vendor receives anything. No change to the existing digest's behavior.
