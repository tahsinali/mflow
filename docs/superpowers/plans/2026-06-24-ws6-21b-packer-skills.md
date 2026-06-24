# WS-6 #21b — Packer Specialization Model + Skill-Affinity Ordering

> **For agentic workers:** Use superpowers:subagent-driven-development or superpowers:executing-plans to implement task-by-task. On execution, FIRST copy this plan to `docs/superpowers/plans/2026-06-24-ws6-21b-packer-skills.md` (plan-mode only allowed editing the harness plan file).

**Goal:** Turn the single shared `packer` task queue into a personalized, specialization-aware feed for ~20 packers — by modelling the 6 real packer specializations as skills, making the packing task graph distinguish them, gating the heavy-lift steps, and ranking each worker's load-time feed by skill affinity.

**Architecture:** Five linked pieces on top of the 21a skills groundwork. Skills stay Mongo-only (affinity), except sealing/cartoning which become hard gates (require a `User` lookup at task start). Ordering is computed server-side as a per-task `rank` the frozen-list client sorts by.

**Tech Stack:** Express 5 + Mongoose + TS backend; React 19 + Vite frontend; Vitest (`src/**/test-*.ts`).

## Context

We just shipped 21a (assign worker skills on Users & Roles; `services/skills.ts` catalog + `User.skills` + `test-user-skills.ts`). 21b is the payoff: the floor has ~20 packers who each specialize in **Batch-coding, Stickering, Manual fill, Machine fill, Sealing, or Cartoning**, all sharing one undifferentiated `packer` queue ordered only by `sequence`. Affinity ranking makes each packer see their work first. But the current task graph can't represent the specializations: stickering has no task, machine/manual fill are one task, and sealing/cartoning are physical (lifting) jobs that shouldn't be pickable by just anyone. So 21b is a model change (graph + config + access) plus the ranking, not just a sort.

## Global Constraints / Decisions (locked with owner)

- **Affinity is packer-only.** Milling/sieving have no within-role spread; their queues rank by urgency/sequence only. Don't add skills for them.
- **New skills catalog (6):** `batch_coding, stickering, manual_fill, machine_fill, sealing, cartoning`. Retire `milling, sieving, filling, cleaning` from the catalog. (Cleaning is #22 — a separate non-workflow checklist for a fixed pair; out of scope here.)
- **Sealing & cartoning = HARD GATE** (require the skill + role to start). The other four = soft affinity (rank only, still pickable).
- **Gender is never modelled** — the lifting restriction is expressed purely as "has the sealing/cartoning skill or not"; admins grant accordingly.
- **Stickering = new conditional task** `packer_apply_labels`, inserted after `packer_code_all_pouches`, included for every job **except printed-pouch jobs** (printed pouches are pre-printed). Detected from the SKU's BOM (`PackingMaterial.category === 'printed_pouch'`). Default to *include* when unknown (manual jobs without a BOM/SKU) — jars/blank pouches all need labels.
- **Fill method (machine|manual)** is a per-product config on `ProductConfig` (keyed by grainVariety/`productKey`), stamped onto the fill `Task` at creation. Same `packer_fill_pouches` taskType (NOT a new type — preserves consumption/FG/poExpiry coupling); differentiated by a `fillMethod` attribute.
- **Consumption attribution: keep as-is (Option A).** `packer_apply_labels` is a mark-done workflow gate that consumes NO material; label/pouch consumption stays on `packer_code_all_pouches`/`packer_fill_pouches` (already correct because consumption intersects the SKU's BOM). Moving label consumption onto the stickering step (Option B — needs a tally + count form) is deferred.
- **Affinity ranking v1 = skill-affinity → urgency(dueDate) → sequence.** Blocking-downstream-impact and changeover-batching tiers are **deferred to v2** (no worker-level "downstream waiting" signal exists yet; affinity is the headline value for the packer pool). Flag this in the UI/PR, don't silently drop.

---

## Integration / Blast-Radius Checklist

Adding a packer task type + a fill attribute touches many task consumers. Every task below must address its row or explicitly confirm "no change, verified."

| # | Consumer (file) | Impact of new `packer_apply_labels` / `fillMethod` | Action |
|---|---|---|---|
| 1 | **Workflow graph** `workflows/flour.ts` | new template + fill dep rewire; repack/outsourced reuse `PACKING_AND_DISPATCH` so they inherit it | Task 2 |
| 2 | **Task creation** `services/taskEngine.ts createTasksForJob` | conditional drop for printed pouch; stamp `fillMethod` | Tasks 2,3 |
| 3 | **Speed/measurement** `services/durations.ts DEFAULT_EXPECTED_MINUTES` | unknown taskType → FALLBACK 60; needs a real baseline | Task 2: add `packer_apply_labels: 20`. Verify Task Durations admin (`routes/admin.ts` scheduling/duration config + frontend) lists it (it reads defaults+overrides, so auto-appears). |
| 4 | **Scheduling** `services/scheduling.ts computeStageDueDates` | keyed by `stage` | No change — `packer_apply_labels` uses `stage:'packing'`, inherits packing due date. Verify. |
| 5 | **Watch Tower** `services/poMonitor.ts buildMonitorRows/classifyTask` | iterates a job's tasks generically | No change — generic; new task shows with its flag. Verify no hardcoded packer list (grep confirms poMonitor has none). |
| 6 | **PO Progress** `routes/po.ts /monitor` + `frontend PoProgressPage` | done/total from the same task list | No change — blank-pouch jobs get +1 total (correct), printed-pouch jobs unaffected. Verify count is generic. |
| 7 | **Packing-material consumption** `services/materials.ts TASK_CATEGORIES` + `routes/packTally.ts` | consumption is task-type-keyed, intersected w/ BOM | Option A: no change. `packer_apply_labels` NOT added to `PACK_TASK_TYPES`/`TASK_CATEGORIES`; labels still deducted at `packer_code_all_pouches`. Document. |
| 8 | **Pack tally / counts** `routes/packTally.ts PACK_TASK_TYPES` | only listed types record counts | No change — apply_labels is mark-done; fill unchanged (same type). |
| 9 | **Finished goods** `services/finishedGoods.ts` + `taskEngine` box&carton hook | produced@box_and_carton, dispatched@challan | No change — fill split is attribute-only; box_and_carton untouched. Verify. |
| 10 | **poExpiry** `services/poExpiry.ts` (left-behind summary) | reads `PackTally taskType:'packer_fill_pouches'` | No change — fill taskType unchanged. Verify. |
| 11 | **Frontend display** `tasks/TaskCard.tsx` (`TASK_DISPLAY` + two packer task-type arrays at L16 & L59-61) | new type renders as raw id + mis-grouped if absent | Task 2: add `packer_apply_labels:'Apply Labels'`; insert into the packing-order array; (optional) rename `packer_code_all_pouches` display to `'Apply Batch Code'`. |
| 12 | **Task forms** `tasks/taskForms.tsx` (registry) + `FillForm.tsx` | unregistered type → Mark Done fallback | Task 2: apply_labels = no form (Mark Done). Task 3: FillForm stays for both methods; optionally show a "Machine"/"Manual" badge from `fillMethod`. |
| 13 | **Consolidation** `tasks/consolidation.ts CONSOLIDATABLE_TASK_TYPES` | miller/siever only | No change — packer tasks aren't consolidated. Verify. |
| 14 | **Skills service** `services/skills.ts` | catalog/maps/affinity | Task 1 (+ `GATE_SKILLS`, fill-method-aware match). |
| 15 | **Access gate** `routes/tasks.ts canDoTask` (start+complete+merged) | role-only today | Task 4: gate seal/carton on skill; User lookup. |
| 16 | **Worker feed order** `routes/tasks.ts /my` + `tasks/TaskQueue.tsx` | server sorts by sequence; client re-sorts initial set by `effDue` | Task 5: server `rank`; client sorts by `rank`. |
| 17 | **Seeds** `demo/seedDemo.ts`, `seed-batchcode-test.ts`, `seed-pm-test.ts`, `seed-stock-test-data.ts` | jobs staged past coding now have an extra step for blank-pouch SKUs | Task 2/6: update seeds that complete through fill to also complete `packer_apply_labels` (or use printed-pouch SKUs to skip). |
| 18 | **Graph/count tests** `test-workflow.ts`, `test-ws2-workflow-restructure.ts`, `test-tasks-routes-contract.ts` (28-task), `test-materials.ts`, `test-user-skills.ts`, `test-watchtower.ts`, `test-raw-consumption-flowthrough.ts`, `test-purge-isolation.ts`, `test-user-roles.ts` | task counts, fill fan-in, catalog asserts | Update per task + a final full-suite sweep. |

---

## Task 1 — Revise the skills catalog + gate metadata + fill-method-aware affinity

**Files:** Modify `backend/src/services/skills.ts`, `backend/src/models/User.ts` (enum), `frontend/src/admin/UsersAdminPage.tsx` (`SKILLS` const), `backend/src/test-user-skills.ts`.

**Approach:**
- New `SKILLS = ['batch_coding','stickering','manual_fill','machine_fill','sealing','cartoning']`.
- `SKILL_TASK_TYPES`: `batch_coding → [packer_print_sample_pouches, packer_upload_sample_photo, packer_code_all_pouches]`; `stickering → [packer_apply_labels]`; `manual_fill → [packer_fill_pouches]`; `machine_fill → [packer_fill_pouches]`; `sealing → [packer_seal_pouches]`; `cartoning → [packer_box_and_carton]`.
- Add `export const GATE_SKILLS` mapping the gated task types to their required skill: `{ packer_seal_pouches:'sealing', packer_box_and_carton:'cartoning' }`.
- Change affinity to be fill-method aware. Replace `skillMatchesTask(skills, taskType)` with `skillMatchesTask(skills, task: { taskType: string; fillMethod?: 'machine'|'manual' })`:
  - For `packer_fill_pouches`: match `machine_fill` iff `fillMethod === 'machine'`, `manual_fill` iff `fillMethod !== 'machine'` (default manual).
  - Else: match via `TASK_TYPE_SKILLS[taskType]` as today.
- Add `export const requiredSkillFor = (taskType) => GATE_SKILLS[taskType] ?? null`.
- `User.skills` enum → the 6 new values. (No prod assignments exist yet — 21a shipped today; confirm in verification before deploy.)

**Steps:**
- [ ] Update `test-user-skills.ts`: assert 6 skills, `GATE_SKILLS` has sealing/cartoning, `skillMatchesTask({taskType:'packer_fill_pouches',fillMethod:'machine'}, ['machine_fill'])===true` and `===false` for `['manual_fill']`, stickering↔packer_apply_labels, and the existing "skills never widen access" assertion still holds.
- [ ] Run `npx vitest run src/test-user-skills.ts` → FAIL (catalog mismatch).
- [ ] Implement the catalog/map/gate/match changes in `skills.ts` + `User.ts` enum + `UsersAdminPage.tsx` SKILLS.
- [ ] Run the test → PASS. `npx tsc --noEmit`.
- [ ] Commit: `feat(skills): revise catalog to 6 packer specializations + gate metadata + fill-method affinity`.

## Task 2 — Conditional `packer_apply_labels` task (stickering) + all display/measurement wiring

**Files:** Modify `backend/src/workflows/flour.ts`, `backend/src/services/taskEngine.ts` (`createTasksForJob`), `backend/src/services/durations.ts`, `frontend/src/tasks/TaskCard.tsx`. New helper in `backend/src/services/materials.ts` (`jobUsesPrintedPouch`). Test: `backend/src/test-apply-labels-task.ts`.

**Approach:**
- `flour.ts`: add template `{ taskType:'packer_apply_labels', roleRequired:'packer', sequence:23, dependsOn:['packer_code_all_pouches'], displayName:'Apply Labels', stage:'packing' }`; renumber subsequent packing sequences (+1) OR use a fractional sequence to avoid renumber churn — **prefer renumber** so `sequence` stays integer and ordering is clean. Rewire `packer_fill_pouches.dependsOn` to `['packer_apply_labels','qm_flour_moisture_test']`. Because repack/outsourced build from `PACKING_AND_DISPATCH`, they inherit it automatically.
- New `jobUsesPrintedPouch(orgId, clientSku): Promise<boolean>` in `materials.ts`: `MaterialBom.findOne({orgId, productSku: clientSku})` → if a line's `materialId` resolves to `PackingMaterial.category==='printed_pouch'` return true; missing BOM/SKU → false (so step is included).
- `createTasksForJob`: it already loads the job. After selecting `template = workflowFor(mode)`, compute `printed = job.clientSku ? await jobUsesPrintedPouch(orgId, job.clientSku) : false`; if `printed`, `template = template.filter(t => t.taskType !== 'packer_apply_labels')`. The existing `.filter(Boolean)` dep-wiring drops fill's now-missing dep automatically.
- `durations.ts`: add `packer_apply_labels: 20` to `DEFAULT_EXPECTED_MINUTES`.
- `TaskCard.tsx`: add `packer_apply_labels:'Apply Labels'` to `TASK_DISPLAY`; insert `'packer_apply_labels'` into the packing-order array (after `packer_code_all_pouches`); optionally rename `packer_code_all_pouches` display to `'Apply Batch Code'`. No form registered → Mark Done fallback (verify `taskForms.tsx` has no entry, which is correct).

**Steps:**
- [ ] Write `test-apply-labels-task.ts`: (a) a job whose SKU BOM has a `blank_pouch` (+labels) → after `createTasksForJob`, a `packer_apply_labels` task exists and `packer_fill_pouches.dependsOn` includes its id; (b) a job whose SKU BOM has a `printed_pouch` → NO `packer_apply_labels` task and fill depends only on coding (+moisture). Seed BOM + PackingMaterial + job directly.
- [ ] Run → FAIL.
- [ ] Implement flour.ts + helper + createTasksForJob filter + durations + TaskCard.
- [ ] Run → PASS. Update `test-workflow.ts` / `test-tasks-routes-contract.ts` task-count expectations (+1 for blank-pouch path) and `test-ws2-workflow-restructure.ts` fill fan-in (now via apply_labels). `npx tsc --noEmit`; `npm run build` (frontend).
- [ ] Commit: `feat(packing): conditional Apply Labels (stickering) task for non-printed-pouch jobs`.

## Task 3 — Fill method config + stamp `fillMethod` on the fill task

**Files:** Modify `backend/src/models/ProductConfig.ts` (`machineFilled` bool), `backend/src/routes/productConfig.ts` (toggle), `backend/src/models/Task.ts` (`fillMethod` enum field), `backend/src/services/taskEngine.ts` (stamp at creation), `frontend/src/config/ProductConfigPage.tsx` (toggle UI). Test: `backend/src/test-fill-method.ts`.

**Approach:**
- `ProductConfig`: add `machineFilled: { type: Boolean, default: false }`.
- `productConfig.ts`: add `POST /:productKey/machine-filled` (plant_manager) setting the flag + `ConfigAuditLog` entry, mirroring the existing `lot-size`/`psd-spec` handlers.
- `Task` model: add `fillMethod: { type: String, enum: ['machine','manual'] }` (unset for non-fill tasks).
- `createTasksForJob`: after insert, look up `ProductConfig.findOne({orgId, productKey: job.grainVariety})`; on the `packer_fill_pouches` task set `fillMethod = config?.machineFilled ? 'machine' : 'manual'` (single `Task.updateOne`). Include `fillMethod` in the `/tasks/my` populated payload (it's a Task field, already returned).
- `ProductConfigPage.tsx`: a "Machine-filled" toggle per product calling the new route.

**Steps:**
- [ ] Write `test-fill-method.ts`: product config `machineFilled:true` → fill task `fillMethod:'machine'`; absent/false → `'manual'`.
- [ ] Run → FAIL.
- [ ] Implement model + route + taskEngine stamp + config page toggle.
- [ ] Run → PASS. `npx tsc --noEmit`; frontend build.
- [ ] Commit: `feat(packing): per-product machine/manual fill config stamped on fill task`.

## Task 4 — Hard-gate sealing & cartoning at task start

**Files:** Modify `backend/src/routes/tasks.ts` (`canDoTask` + start/complete handlers). Test: extend `backend/src/test-tasks-routes-contract.ts` (or new `test-skill-gate.ts`).

**Approach:**
- Extend `canDoTask(roles, task, skills?: string[])`: keep current role logic; THEN, if `requiredSkillFor(task.taskType)` returns a skill, require `skills?.includes(thatSkill)` (in addition to role). Non-gated tasks unaffected; 2-arg calls (skills undefined) still work for non-gated types (gated types with no skills arg → denied, which is correct/fail-safe).
- Start + complete handlers: load the caller's skills once — `const u = await User.findOne({ firebaseUid: res.locals.uid }).select('skills').lean()` — and pass `u?.skills ?? []` to `canDoTask`. Return `403 { error: 'skill_required' }` when the gate fails (distinguish from role `403`).
- merged-complete path: gated types aren't consolidatable, so pass `[]` — harmless.

**Steps:**
- [ ] Write tests: packer WITHOUT `sealing` → `POST /tasks/:id/start` on a `packer_seal_pouches` task → 403 `skill_required`; WITH `sealing` → ok. Unit: `canDoTask(['packer'], sealTask, [])===false`, `(['packer'], sealTask, ['sealing'])===true`, `(['packer'], fillTask, [])===true` (non-gated unaffected). Keep the existing "skills never widen access" assertion green.
- [ ] Run → FAIL.
- [ ] Implement `canDoTask` change + User lookup in start/complete.
- [ ] Run → PASS. `npx tsc --noEmit`.
- [ ] Commit: `feat(tasks): hard-gate sealing & cartoning behind worker skills`.

## Task 5 — Skill-affinity load-time ranking in the worker feed

**Files:** Modify `backend/src/routes/tasks.ts` (`/my`), `frontend/src/tasks/TaskQueue.tsx` (sort the appended set by server `rank`). Test: `backend/src/test-task-affinity-rank.ts`.

**Approach:**
- `/tasks/my`: load caller skills (`User.findOne({firebaseUid: res.locals.uid}).select('skills')`). After fetching+populating tasks, compute a numeric `rank` per task and attach it to the JSON (lower = higher priority):
  - `rankTuple = [ skillMatchesTask(skills, task) ? 0 : 1, effectiveDueMs(task), sequence ]` → emit a single sortable `rank` or return the tuple fields. Simplest: sort the array by the tuple and also attach `affinityMatch: boolean` + keep `sequence`; the client sorts by `affinityMatch` then due then sequence. **Recommended:** attach `rank` (integer index after server sort) so the client just sorts ascending by `rank`.
  - `effectiveDueMs` = `task.dueDate ?? job.deliveryDeadline ?? Infinity`.
- `TaskQueue.tsx`: in the reconciliation effect, sort the `rest` (newly-added) by server `rank` instead of `effDue` (fallback to `effDue` if `rank` absent). Frozen/kept order and ribbon/opened logic unchanged — affinity sets the baseline each load; new arrivals still surface as ribbons.

**Steps:**
- [ ] Write `test-task-affinity-rank.ts`: seed a packer (skills `['machine_fill']`) + several ready packer tasks incl. a machine fill task and non-matching tasks with nearer due dates; `GET /tasks/my` → the machine-fill task ranks ahead of non-matching despite due dates (affinity tier wins); among equal affinity, earlier due first.
- [ ] Run → FAIL.
- [ ] Implement `/my` rank computation (reuse `skillMatchesTask` from Task 1) + client sort-by-rank.
- [ ] Run → PASS. Frontend build.
- [ ] Commit: `feat(tasks): skill-affinity load-time ranking for the packer feed`.

## Task 6 — Seeds + full-suite sweep + browser verification

**Files:** `backend/src/demo/seedDemo.ts`, `seed-batchcode-test.ts`, `seed-pm-test.ts`, `seed-stock-test-data.ts`; any failing `test-*.ts`.

**Steps:**
- [ ] Update seeds that stage jobs past `packer_code_all_pouches` so blank-pouch jobs also complete `packer_apply_labels` (or point them at printed-pouch SKUs to skip).
- [ ] `npx vitest run` (full) — fix every fallout (graph counts, fan-in, materials, watchtower, purge, roles). Expect green.
- [ ] `npx tsc --noEmit` (backend) + `npm run build` (frontend).
- [ ] Commit: `test(packing): update seeds + suites for apply-labels + fill method + skill gate`.

---

## Verification (end-to-end)

1. **Automated:** full `npx vitest run` green; backend `tsc --noEmit`; frontend `npm run build`.
2. **Pre-deploy data check:** confirm no prod `User` has a retired skill value (`milling/sieving/filling/cleaning`) before the enum change — query `users` collection; 21a shipped today so expect none.
3. **Browser (demo org, via verifier-ui):**
   - Users & Roles: assign `machine_fill` to one packer, `sealing` to another; confirm the picker shows the 6 new skills.
   - Create a blank-pouch job and a printed-pouch job (distinct SKUs/BOMs); confirm the blank one has an "Apply Labels" step and the printed one does not (`/po/progress` task counts differ by 1).
   - Set a product to machine-filled in Product Config; create a job; confirm its fill task is machine and that the machine-fill packer sees it ranked to the top of their `/tasks/my`.
   - As a packer WITHOUT sealing, attempt to start a Seal task → blocked (`skill_required`); with sealing → allowed.
   - Confirm Watch Tower + PO Progress render the new task with no errors; Task Durations shows "Apply Labels".

## Deferred (not in this plan)
- Blocking-downstream-impact and changeover-batching ranking tiers (v2).
- Option B consumption (move label deduction onto the stickering step with its own tally/count form).
- Cleaning (#22): separate non-workflow checklist for a fixed pair.
- Per-SKU (vs per-grainVariety) fill-method granularity, if a variety ever needs mixed methods.
