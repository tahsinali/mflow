# Cutover Runbook — Plan-Driven Milling & Sieving (v1)

**Feature branch:** `feat/plan-driven-milling`
**Plan:** `docs/superpowers/plans/2026-08-09-plan-driven-milling.md`
**Stance:** gentle drain — no purge, no big-bang migration script. Deploy on a normal day.

## What this feature changes

Milling and sieving are no longer per-PO job tasks. Flour is now **standalone, fungible inventory** produced against a manager's plain daily **Mill Plan**, QC'd as a day-variety lot, and drawn by packing from the shared variety pool (which already worked). Packing / QC / dispatch stay PO-driven.

New surfaces:
- **Manager → Mill Plan** (`plant_manager`/`ops_manager`/`supervisor`): set per-variety daily target kg; see derived done/to-go.
- **Siever → Production** (`siever`): record a run per grain lot (grain lot FEFO-defaulted, grain used, sieved flour out, choker), optional grain-condition check.
- **QM → Flour QC Queue** (`quality_manager`): pass-&-release or hold a day-variety group (moisture reading).
- **QM → Flour Held** (`quality_manager`): release-with-correction or discard-as-waste a held group.

## Why the cutover is gentle (no drama)

Packing **already** treats flour as a shared variety pool (`availability.ts` `evaluateTask` → `computeStock()[variety].qcPassedOnHand`, since the 2026-08-08 reservation fix). This feature only changes *where flour records live*, and does it additively:

1. **New jobs** created after deploy get the trimmed **packing-only** workflow (`workflowFor('in_house')` → `packingOnlyWorkflow`): no `qm_grain_inspection`/`miller_milling`/`qm_trial_psd_check`/`siever_sieve_run`/`qm_flour_moisture_test`. They go straight to batch-code → pack → QC.
2. **In-flight jobs** created before deploy keep their old task graph and finish normally — their milling/sieving task **handlers/forms were NOT deleted**, only the template selection changed.
3. **Existing flour** (job-stamped `SubLot`s) stays drawable: `computeStock` dual-reads variety as `subLot.variety ?? job.grainVariety`, so legacy job-stamped lots and new job-less lots pool together and drain oldest-first (FEFO). Reversed lots are excluded from all pool math.

Result: no window where flour is invisible, no re-planning from scratch, no migration script. Old flour drains over days; new flour flows in the new shape.

## Deploy steps

1. **Merge** `feat/plan-driven-milling` → `main` from the primary checkout (`~/code/mflow`), after `git status` is clean there.
2. **Backend:** deploy Cloud Run `mflow-api` (`asia-south1`) from the integrated primary checkout.
3. **Frontend:** `cp ~/code/mflow/frontend/.env` if deploying from a worktree (avoids the blank-bundle `auth/invalid-api-key`), then `npm run build` + `firebase deploy --only hosting` (IPv4 `NODE_OPTIONS`). Verify `grep AIza dist/assets/index-*.js`.
4. **Confirm `settings.mode`** (`pilot`/`live`) is correct per org — it drives whether new flour production is `isTest` org-scoped. `millstory-bangalore` = live.
5. No data migration, no cron changes, no seed scripts required.

## Post-deploy smoke (per role)

1. `plant_manager` → Mill Plan: set a Sharbati target, save, reload → persists; done=0 / to-go=target.
2. `siever` → Production: record a grain-lot run (grain→flour+choker) → flour shows as `pend` in stock; Mill Plan "done" ticks up; grain lot deducted (FEFO).
3. `quality_manager` → Flour QC Queue: release the day-variety group → flour becomes `pass`/drawable. (Hold path → group stays out of pool; Held page → discard removes it entirely, release-with-correction returns it.)
4. Create a new flour PO/job → it is **packing-only** (no mill/sieve cards) and packing is unblocked from the pool.
5. `packer` completes the pack → flour on-hand drops by the drawn amount; pouch→lot genealogy recorded.

## Known behavior / follow-ups (v1)

- **Milling-stage makeup is obsolete for plan-driven jobs.** `services/makeup.ts`'s milling-shortfall branch has no job-graph task to act on for new packing-only jobs. This is **inert, not harmful**: such a shortfall degrades to the child drawing from the shared pool and blocking at pack time (`insufficient_flour`) if the pool can't cover it — which is the correct v1 behavior (manager sees the block and raises the Mill Plan). Two follow-ups: (a) `SpawnOutcome.startStage: 'milling'` is now a cosmetically misleading label (no frontend consumes it); (b) there is no automatic Mill-Plan bump replacing the lost re-mill task — that is deferred "intelligence" (see below). Consider a small guard to force packing-stage makeup for plan-driven jobs, or leave as-is.
- **Deferred "intelligence" (explicit v1 fast-follows, NOT built):** the "today's target" proposal engine, the demand rollup, shortage/coverage warnings + alarm + digest integration, the board urgency date-walk, plan-edit notifications, blends as a second plan line-type, plan-edit audit trail (old→new).
- **Inherent non-transactional windows** (no cross-collection transactions exist in this stack): production run and correction do paired SubLot+ledger writes sequentially. Correction was reordered to make any crash window *additive* (over-count), never subtractive (stock-loss). This matches the repo-wide accepted pattern for all consumption paths.
- **Deferred minors** (final-review triage list): unnecessary `as any` casts in `test-flour-pool-jobless.ts`; `ProductionPlan` uses a named export where sibling models use `export default`; PlanBoard negative-target silently dropped on save; grain-lots picker N+1 `lotRemaining` query; job-less SubLot `index` counter race (cosmetic); `pendingFlourGroups`/`heldFlourGroups` JS grouping (fine at volume); midnight day-key staleness on QM/plan pages (pre-existing house pattern); dead `validateCorrection` error codes; `||0` fallback on reversal delta.

## Later cleanup (after legacy flour fully drains — weeks)

- The `variety ?? job.grainVariety` fallback in `computeStock` becomes dead once no job-stamped `SubLot`s remain drawable — remove it then.
- The retired task-type handlers/forms (`miller_milling`, `siever_sieve_run`, `qm_trial_psd_check`, `qm_flour_moisture_test`, `qm_grain_inspection` for flour) can be removed once no in-flight pre-cutover jobs reference them.
