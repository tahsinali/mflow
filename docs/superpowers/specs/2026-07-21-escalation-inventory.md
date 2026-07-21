# MFlow Escalation & Reminder Inventory

**Date:** 2026-07-21
**Why:** Before deciding whether to build a shared reminder/escalation layer, map every place the system
*should* nudge or escalate a human today — and find the gaps. Gathered by a read-only audit of
`backend/src` (four parallel agents; file:line citations are theirs, spot-checkable).

---

## Executive summary — five findings

1. **There is essentially no push layer. Of ~28 SystemFlag types, exactly ONE emails a human**
   (`external_lab_lapsed`). Every other flag — including **critical** ones like a worker's STOP-WORK
   incident, a floor help request, "finished goods dispatched with no stock", and "firm PO can't be
   filled" — is **board-only**: it writes a row that surfaces solely when a manager happens to be looking
   at the Live Alarms board (`GET /flags`). The model comment admits it: *"routing/PA/push is a separate
   later project."* This is the single biggest gap.

2. **Only two email paths resolve recipients by ROLE** (the lab-lapse email and the new receipt-reminder
   escalation). **Every PO and finance email goes to a hand-maintained address list** (`poNotifyEmails`,
   `financeNotifyEmails`, per-client `billingEmail`). These break silently when staff change — the exact
   failure `emailsForRoles` was written to prevent ("Prefer this for any new alert" — `roleRecipients.ts:8`).

3. **The codebase has exactly one real escalation ladder — `services/escalation.ts` (built this session) —
   and it is wired only to `receiptReminderSweep`, which raises no flag.** So the one escalation engine and
   the entire flag system are **completely disjoint**. Nothing bridges a raised flag into the ladder.

4. **Trigger mechanism is inconsistent (three ways).** `setInterval` in `index.ts` (3 sweeps, drifts on
   every restart), `x-cron-secret` HTTP routes (6 sweeps — silently never run if `CRON_SECRET`/Scheduler
   is misconfigured), and one `requireAuth`-only route (`/po/sweep-expired`, can't be cron-driven). The new
   receipt sweep is `setInterval`-only with no route and no per-day idempotency marker (re-sends on restart).

5. **Real duplication already exists** to harvest: six hand-rolled copies of the
   `Organization.find().select('slug')` per-org loop, and two divergent `DigestLine` + HTML-renderer stacks
   (finance vs. escalation).

**Net:** the valuable shared thing is NOT a config-driven "engine every feature registers into." It's a
**bridge** — the flag board is already a near-perfect event source (typed, severity-graded, role-addressed,
deduped), and the escalation ladder is already a near-perfect delivery policy. They just aren't connected.

---

## A. The delivery layer (what can actually reach a human)

| Channel | Reality |
|---|---|
| **Email** | One real sender: `sendResendEmail` (`services/email.ts:61`) + self-contained `notifyPoEvent` (`:181`). No-ops without `RESEND_API_KEY`. Four callers: PO lifecycle, finance digest, receipt reminders, lab-lapse. |
| **Flag / "Live Alarm"** | `emitFlag` (`services/flags.ts:47`) does exactly one thing — `SystemFlag.create`. **No email/push/RTDB.** Surfaces only via `GET /flags` polling (`routes/flags.ts:51`), role-filtered. "Live alarm" = a row on a board a browser pulls. |
| **Push / FCM / SMS / WhatsApp** | **None in app code.** `grep getMessaging\|fcm\|webpush\|twilio\|whatsapp` → zero hits. RTDB is used only for mill-check timers. |

---

## B. The escalation surface — every flag, and whether anyone is actually told

**One email exception, then 27 board-only.** (Severity + raise site from the audit.)

| Flag type | Sev | Raised when (file:line) | Human pushed? |
|---|---|---|---|
| `external_lab_lapsed` | warn | Lab report expired — `labTestSweep.ts:35` | **EMAIL → QM+PM** ✅ |
| `compliance_incident` | **crit** | Worker files STOP-WORK — `routes/compliance.ts:500` | board-only ⚠️ |
| `fg_dispatch_no_stock` | **crit** | White-label shipped beyond received stock — `finishedGoods.ts:119` | board-only ⚠️ |
| `help_request` | **crit** | Worker asks for help on the floor — `routes/flags.ts:22` | board-only ⚠️ |
| `rush_po` | **crit** | PO flipped to same/next-day dispatch — `routes/po.ts:407` | board-only ⚠️ |
| `qc_hold` | **crit** | Gating QM task fails → job quarantined — `taskEngine.ts:574` | board-only ⚠️ |
| `compliance_repeat_fail` | **crit** | Same work fails verification ≥2× — `complianceSweep.ts:204` | board-only ⚠️ |
| `po_uncoverable` | **crit** | Firm PO unfillable from stock (live-derived) — `coverageFlags.ts:37` | board-only ⚠️ |
| `production_shortfall` | crit/warn | Carton step short, no makeup — `taskEngine.ts:380` | board-only |
| `compliance_fail` | warn | Verifier fails / nightly skip — `compliance.ts:560`, `complianceSweep.ts:168` | board-only |
| `compliance_unverified` | warn | Sign-off idle >24h — `complianceSweep.ts:183` | board-only |
| `low_stock` | warn | Below reorder / short for orders — `inventorySweep.ts:38`, `materials.ts:294` | board-only |
| `negative_stock` | warn | On-hand < 0 — `inventorySweep.ts:64` | board-only |
| `task_blocked` | warn | Pack task, no material, units owed — `taskBlocked.ts:50` | board-only |
| `completion_variance` | warn | Packing tally ≠ target — `completionVariance.ts:18` | board-only |
| `carton_reconcile_mismatch` | warn | Carton count can't hold packets — `taskEngine.ts:364` | board-only |
| `packing_leftover` | warn | Coded-but-unsealed/unfilled leftovers — `taskEngine.ts:426,498` | board-only |
| `traceability_gap` / `stock_discrepancy` | warn | Draw with no traceable lots / short lots — `intermediateConsumption.ts:40`, `rawConsumption.ts:124` | board-only |
| `new_sku` / `needs_bom` / `needs_product_config` / `needs_material_key` | warn | PO ingestion hits unconfigured SKU — `skuDetermination.ts:101–151` | board-only |
| `untrusted_po_date` | info | PO uploaded, dates need entry — `routes/po.ts:224` | board-only |
| `watchtower_stale` / `idle_job` / `dispatch_overdue` | warn | Watchtower sweep — `watchtowerData.ts:107,150,206` | board-only |
| `qc_not_tested_digest` | warn | EOD "not tested" digest (a flag, not email) — `qcDigest.ts:46` | board-only |

**Stale taxonomy:** `flagTaxonomy.ts` registers 5 types with no live emitter (`quality_approval`,
`declared_empty`, `coverage_breach`, `needs_config`, `untrusted_date`); the code emits `untrusted_po_date`,
which is itself unregistered. Cosmetic drift — worth a cleanup.

---

## C. Scheduled sweeps (the timer layer)

| Sweep | Trigger (file:line) | Cadence | Action on hit |
|---|---|---|---|
| PO expiry | `setInterval` `index.ts:13` + manual `/po/sweep-expired` (no cron secret) | 24h | **read-only** (now a no-op report) |
| Inventory shortage | `setInterval` `index.ts:14` **+** cron `/inventory/shortage-sweep` | 24h | flags (`low_stock`/`negative_stock`) + ages out stale flags |
| **Receipt reminder** (new) | `setInterval` `index.ts:15` **only** — no route | 24h | **email escalation digests**; no flag, no per-day marker |
| Watch Tower | cron `/watchtower/sweep` only | Scheduler | flags (`watchtower_stale`/`idle_job`/`dispatch_overdue`) |
| Finance / AR-AP | cron `/accounts/sweep` only | Scheduler | **email** digest + dunning; no flag |
| Lab-report lapse | cron `/labTests/sweep` only | Scheduler | flag **+ email** (the one bridged case) |
| QC not-tested | cron `/quality/qc-digest` only | Scheduler | flag only |
| Compliance overdue | cron `/compliance/sweep` only | Scheduler | flags (named per-person) |

**Risks:** inventory is double-triggered (interval + cron); five sweeps depend *solely* on external
Scheduler (never run if unwired); the receipt sweep can't be triggered/observed on demand and re-sends on
restart.

---

## D. SLA / threshold definitions (where "late / low" is set)

**Configurable without a deploy** (per-org / per-material / per-schedule / per-party): all stock tiers
(`par/amber/red`, `orderMultiple`, `leadTimeDays`, flour `minStockKg`, `yieldPct`), PO `poExpiryDate`,
compliance `frequency`/`intervalDays`/`nextDueAt`, AR/AP `paymentTermsDays`, and a large per-org settings
block (`stockHorizonDays` 3, `leadTimeOffsetDays` 2/2/1/0/2, `jobAtRiskHoursBeforeDeadline` 4, mill/PSD/
hygiene intervals, `millTempMaxC` 50).

**Hardcoded (needs an edit + deploy):** escalation ladder **1/3/5 days** (`escalation.ts:27`), reminder
overdue floor ≥1 day (`receiptReminderSweep.ts:107`), lab validity **3 months** (`externalLabTests.ts:9`),
compliance stale-signoff **24h** + repeat-fail **≥2** (`complianceSweep.ts:178,198`), flag retention **90d**
(`flags.ts:28`), deadline time-of-day **1 PM IST** (`watchtowerData.ts:188`), `AT_RISK_DAYS 2`
(`poMonitor.ts:12`), watchtower `STALE_FACTOR 2` / `OVERRUN 1.5` / `PICKUP 30min` (`watchtower.ts:66`),
dunning re-mail **5d** (`financeDigest.ts:54`).

---

## E. Duplication to harvest (not design)

- **6× per-org loop:** `Organization.find().select('slug')` → for-each is hand-rolled in `financeDigest`,
  `receiptReminderSweep`, `qcDigest`, `labTestSweep`, `complianceSweep`, `watchtowerData`. → one `forEachOrg`.
- **2× digest stack:** `financeDigest.ts` and `escalation.ts` each define their own `DigestLine` + HTML/text
  table renderer. → one renderer.
- **qcDigest is a "digest" in name only** — emits a single consolidated flag, sends no email.

---

## Recommendation (now grounded in the data)

The instinct to avoid a speculative "engine" holds — but the audit surfaces a **specific, non-speculative**
consolidation, because both halves already exist and are merely disconnected:

### 1. Bridge `SystemFlag` → notification, reusing the escalation ladder (highest value)
The flag board is already a typed, severity-graded, **role-addressed**, deduped event stream. The escalation
ladder already resolves roles/uids and renders per-person digests. Wire a subscriber that, per flag type,
either pages immediately, rolls into a daily digest, or stays board-only. This closes ~27 latent gaps at
once — the critical ones (STOP-WORK, help_request, fg_dispatch_no_stock, rush_po) should page, not wait for
someone to open a browser tab.
- **Policy home:** `constants/flagTaxonomy.ts` already classifies every flag — add a `notify` policy there
  (`page` / `digest` / `board`) plus an escalation-tier reference. That keeps *mechanism* (the bus) apart
  from *policy* (per-type), the same split `escalation.ts` already commits to.
- This is a real project (dedup on *notification* not just flag, quiet hours, a delivery channel beyond
  email), bigger than the receipt feature. But it is THE thing.

### 2. Migrate the fragile hand-kept lists to roles (small, mechanical)
Move PO + finance emails from `poNotifyEmails`/`financeNotifyEmails` to `emailsForRoles`/`emailsForUids`.
Removes silent-failure-on-staff-change.

### 3. Extract the duplicated plumbing (harvest)
One `forEachOrg` iterator; one digest renderer. Do this *as* #1 lands, not before.

### 4. Make the ladder parameterizable
Day 1/3/5 fits receipts; a STOP-WORK incident must escalate in minutes and low_stock in days. The bridge
needs a per-event-class policy, so lift the ladder timing into config (per-org + per-flag-type) rather than
the hardcoded `DEFAULT_LADDER`.

**Sequencing:** ship the receipt reminder first (done). Then #2 (cheap, independent win). Then #1+#3+#4 as
one focused "notification bus" project — that is where the real leverage is, and the receipt feature already
proved the ladder + digest primitives it will stand on.
