# Geo-Fenced Attendance → Payout

**Date:** 2026-08-05
**Branch/worktree:** `feat/attendance` → `~/code/mflow-attendance`
**Status:** Phase 1 built (punch + geofence + review + supervisor-marking + Setup config). Phase 2
(payout) not started.

> **Scope gap found during the build — needs a decision.** Decision 6 says v1 covers workers with
> no MFlow login via a supervisor-marked path. It does not, and cannot as written: `User` requires a
> unique `firebaseUid`, so a person with no login has no identity to attach a punch to. What is
> built marks attendance **on behalf of an existing user** — which covers the dead phone, the
> forgotten punch, and the worker who left their phone at home, but not someone with no account.
> The options are (a) create MFlow accounts for everyone being paid — cheap, and the stated
> direction anyway; or (b) add a lightweight login-less `Worker` record, which becomes dead code as
> soon as (a) happens. Recommend (a). Until it's resolved, payroll coverage is limited to
> account-holders.

## Problem

Worker attendance today is "all across the board" — normal hours and overtime are
tracked informally, outside any system, and reconciled by memory at month end. Nothing
connects the person who milled a batch on the 12th to the number that lands in their
pay packet on the 30th.

An earlier scope (2026-08-01) planned to fix this by having HR upload a punch-machine
export every Monday and parsing it. That plan is **superseded**. Attendance is now
captured in MFlow itself: a worker at the warehouse logs in, opens **Punch** in the left
nav, and marks in/out. Location classifies the punch.

This is a better source than the punch machine on three counts:

1. **Identity is exact.** A punch carries the Firebase UID. The export approach's worst
   unknown — matching a name string or employee code in a CSV to an MFlow user — evaporates.
2. **Data is live, not up to 7 days stale.** A missing punch is fixed the same day, while
   the worker still remembers what happened, instead of the following Monday.
3. **No parse pipeline.** No upload → parse-cache → human-review → commit build at all.

The whole upload/export path is dropped. It is not built as a fallback.

## Decisions

Agreed during brainstorming on 2026-08-05:

1. ~~**A punch is never blocked.**~~ **SUPERSEDED later the same day — see Decision 9.**
   The original rule: location classifies a punch but never gates it, because a worker at
   the gate whose GPS won't fix must still be able to mark themselves in, and refusing
   them generates a phone call to a supervisor and kills adoption in week one. That
   reasoning still stands and is why the refusal is a *toggle*, not a hardcoded rule.
2. **Three verdicts, decided server-side:** `inside` (clean, silent, nobody reviews it),
   `outside` (recorded with distance, queued for review), `unknown` (no fix, denied
   permission, or accuracy worse than the configured floor — queued for review).
3. **Fixed salary + exceptions.** Pay is a known per-worker number. Attendance never
   computes it from scratch; it produces *deltas* — deductions for absence, additions for
   approved overtime. Confirmed 2026-08-05, unchanged from the 2026-08-01 scope.
4. **Irregularities are flagged for later human resolution, not blocked at punch time.**
   Missing punch-out, out-of-fence punch, impossible pairs, unknown location — all land in
   a review queue cleared daily or weekly. An unresolved irregularity never stops a worker
   from punching and never silently changes their pay.
5. **Anti-cheat in v1 is the geofence alone.** No selfie capture, no face matching, no
   supervisor roster confirmation. A ~10–30 person mill where everyone knows everyone
   doesn't need it, and each mechanism costs floor friction. Revisit only if abuse appears.
6. **Coverage rolls out.** Not every paid worker has an MFlow login yet. v1 serves
   self-punch to those who do, plus a supervisor-marked path for those who don't, and the
   supervisor path retires on its own as accounts roll out. Payroll must cover 100% of
   people from day one even though self-punch covers only some.
7. **Payroll math is org config, not hardcoded.** Absence divisor, OT rate, OT threshold,
   arrival grace are settings with Indian-mill defaults, tunable from Setup. The 2026-08-01
   scope stalled on pinning these four numbers; making them config removes them from the
   critical path and survives Tahsin changing his mind in month two.
8. **The server owns time and geometry.** The server stamps the punch timestamp and
   computes the distance. A phone's clock can be wrong and a client-computed "I'm inside"
   is trivially forged. The client sends coordinates and accuracy; it never sends a verdict
   and never sends a time.
9. **Punches outside the fence are REFUSED** (`settings.attendance.enforceRadius`, on).
   Added 2026-08-05 after Tahsin asked whether workers could inflate wages by punching from
   far away "as a game". Supersedes Decision 1, with the tradeoff understood and accepted:
   he'd rather risk strictness and watch for complaints than run a system people can play.
   - **Punches with no location are refused too** (`requireLocation`, also on). Initially left
     off to protect workers whose GPS might fail indoors — reversed within the hour once Shobhit
     tested the flow **under the mill's metal roof** and got a good fix. Every worker is on a
     smartphone, and allowing `unknown` through left a one-tap bypass (switch location off, punch
     from anywhere) that defeats the fence entirely.
     - **Residual cost, worth remembering when reading the queue:** a worker *with* location on
       but a fix vaguer than `minAccuracyM` (500 m) also classifies `unknown` and is refused. If
       that hits honest workers, **raise `minAccuracyM`** — that makes more real fixes count and
       be judged by distance, rather than discarded as no-location. Don't reach for
       `requireLocation` first.
   - **Both are toggles, not code**, precisely because Decision 1's reasoning is still sound.
     If honest workers start getting locked out, un-tick the box — no deploy.
   - **A refused attempt is still written**, flagged `rejected: true` and excluded from every
     read path (pairing, day derivation, current in/out state). It can never become worked
     time, but it *is* the record of who tried to punch from where — which is the entire
     reason for switching enforcement on. The dedupe window skips rejected rows too;
     otherwise a retry inside 60 s would replay the refusal as a success.
   - **A refused worker is not stranded.** Supervisor marking from Attendance Review is the
     safety valve, and the refusal message says so.

## Data model

### `AttendancePunch` (new, append-only)

One immutable row per punch event. Never updated after write — corrections are new rows
that supersede, so raw history survives a change to the payroll rules and days can be
re-derived rather than lost.

| Field | Notes |
|---|---|
| `orgId` | from `res.locals.orgId` — never the body |
| `userId` / `userName` | uid + snapshotted display name |
| `type` | `in` \| `out` |
| `at` | **server-stamped**, never client-supplied |
| `lat` / `lng` / `accuracyM` | as reported by the browser; null when denied/unavailable |
| `distanceM` | server-computed haversine to the org fence centre |
| `verdict` | `inside` \| `outside` \| `unknown` |
| `source` | `self` \| `supervisor` \| `system` (task-activity heal) |
| `onBehalfOf` | set when `source: supervisor` — who marked it |
| `note` | supervisor reason for a manual entry |
| `createdBy` | `res.locals.uid` |

### `AttendanceDay` (derived)

One row per worker per date, recomputed from punches. Holds first-in, last-out, worked
minutes, OT minutes, a `status` (`present` / `absent` / `half_day` / `irregular`), the
open exception list, and — once payroll closes the month — a frozen snapshot so a later
config change can't rewrite a paid month.

**Day boundary:** a shift is keyed to the date of its **punch-in**, not to calendar
midnight. A mill running past midnight otherwise splits one shift into two days and pays
neither correctly. Timezone is `Asia/Kolkata` from `Organization.settings.timezone`.

### `Organization.settings.attendance` (new block)

`enabled`, `lat`, `lng`, `radiusM` (default **200** — not 50; see risks),
`minAccuracyM` (worse than this ⇒ `unknown`), `shiftStart`/`shiftEnd`,
`otThresholdMinutes`, `arrivalGraceMinutes`, `absenceDivisor` (26), `otMultiplier` (1.5).

**The mill fence (confirmed 2026-08-05):** Nanda Warehouse **gate** —
`lat 12.879658`, `lng 77.739229`, `radiusM 200`.

> Centred on the **mill entry gate**, supplied by Shobhit — deliberately not on the Google
> Maps place pin (`12.8789385, 77.7389804`), which sits ~85 m SSW of the gate. The gate is
> where people physically punch, so centring there minimises false-`outside` verdicts, which
> is the failure mode that costs a supervisor a phone call. At `radiusM 200` the whole site
> is comfortably inside either way; the gate is simply the better centre.
>
> Do **not** seed from a Maps URL's `@lat,lng` — that is the camera centre, not the place.
> In the URL this location came from, the two differed by ~279 m.
>
> Verify on site before go-live: stand at the gate, punch, and check the recorded `distanceM`.

Sits alongside the existing `weeklyOffDays`, `holidays` and `absenteeismGracePeriodMinutes`,
which this feature reuses rather than duplicating.

### Reuse, don't rebuild

- **`User.wageType` (`daily`/`hourly`/`monthly`) + `User.wageRate` already exist** and are
  the per-worker pay config. Use them.
- **`WorkerWage` is a stub keyed on free-text `workerName`** with no link to a user
  (`backend/src/models/WorkerWage.ts:5`); its only consumer is `sumWagePool()` in
  `services/mis.ts`. Do not extend it. Migrate its rows onto users and leave the MIS
  consumer working during the transition.
- **`ReimbursementClaim` is the approval pattern to clone** for OT: one evolving record,
  status enum, append-only `history[]`, send-back-to-fix, `decidedBy`/`decidedAt`
  (`backend/src/models/ReimbursementClaim.ts:33-67`).
- **`navItems.ts` has `ALL_ROLES`** — meant exactly for things open to every staff member —
  and a `badgeKey` mechanism (`myUpkeep | toReview | toTriage`) for the queue count.

### `isTest` — a footgun to get right

Attendance is **not job-tied**, so it must default `isTest: false` and stay outside purge
scope, like the other master/config models. "Purge test data" walks test *jobs* and their
operational children (`services/testData.ts`); attendance is neither. Wiping a worker's
punch history because someone purged a pilot job would be unrecoverable and would corrupt
a payroll month.

## Flow

**Punching.** The Punch screen is one large button — the worker's name, the current time,
`PUNCH IN` or `PUNCH OUT` depending on state, and a status line. No dropdowns, no forms,
no date pickers. The browser asks for location on first use; whatever comes back (or
doesn't) is attached and the punch is posted. Confirmation is immediate and unambiguous.

**Review.** `outside` and `unknown` punches, missing punch-outs, and impossible pairs
surface in an Attendance Review queue with the worker, time, distance and a map-less
plain-language reason ("marked in 412 m from the mill"). The reviewer accepts, corrects,
or marks absent; every action appends to history.

**Supervisor-marked attendance.** For workers without logins, a supervisor opens a roster
for a date and marks present/absent per person. Writes the same `AttendancePunch` rows
with `source: supervisor` and `onBehalfOf`, so payroll has exactly one input path.

**Month close.** Per worker: base salary − absence deductions + approved OT = payable.
Reviewer resolves outstanding irregularities first; closing freezes the month.

## Phasing

**Phase 1 — attendance truth.** Punch model + geofence + Punch screen + review queue +
supervisor-marked roster. Ships standalone and is immediately useful (who was here, when)
even with no payroll attached.

**Phase 2 — payout.** Payroll policy config, month close, per-worker payout sheet, and
the decision on whether it posts to `Expense`/`AccountEntry` and replaces the
hand-entered MIS labour pool.

Do not build Phase 2 until Phase 1 has run on the floor for a few weeks. The exception
rate in real use is what tells you whether the payroll rules are right.

## Known risks

- **Indoor GPS is unreliable.** A metal-roofed mill gives 50–200 m error and sometimes no
  fix at all. Hence `radiusM` default 200, storing `accuracyM`, and treating a
  low-confidence fix as `unknown` rather than as `outside` — a bad fix must never read as
  "this worker wasn't here".
- **A denied browser location prompt is sticky.** Chrome remembers the block and the
  worker can't easily undo it. Needs an explicit in-app state: *your location is blocked,
  here's how to re-enable it — your punch was still recorded.* The never-block rule (D1)
  is what makes that survivable.
- **Browser geolocation is forgeable** via devtools or a mock-location app. Accepted under
  D5; the geofence deters casual drift, not a determined faker.
- **Offline punching is out of scope.** The server stamps time, so a client-queued offline
  punch would carry an untrustworthy timestamp. A failed punch shows a clear error and the
  supervisor-marked path covers it.
- **Two people, one phone** is invisible to a geofence. Accepted under D5.

## Later, not now

- **Task activity as a second attendance signal.** Completing a milling task at 14:00
  proves presence at 14:00. A forgotten punch-out then becomes a one-tap confirm ("last
  activity 18:40 — punch out then?") instead of a supervisor ticket. Only MFlow can do
  this, because the work and the attendance live in the same app.
- **Live floor roster** — who is on site right now — and eventually gating task assignment
  on being punched in.
- Leave/holiday balances, multi-site fences, shift rosters, PF/ESI/advances.

## Who owns the queue (resolved 2026-08-05)

**No `hr` role is added.** Attendance irregularities are an *ops* problem, not an HR one —
HR enters only for pay discussions, which is Phase 2 territory. So:

- **Irregularity review queue:** `supervisor` + `ops_manager` + `plant_manager`.
- **Payout screen (Phase 2):** `ops_manager` + `plant_manager`.

This matches the 2026-08-01 routing (Raja/Sonu verify, Shobhit approves) and avoids an
enum change, a Firebase custom-claim migration, and nav gating across the app. Revisit if
a real HR person joins.
