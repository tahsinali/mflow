# MFlow — Changes To Do

Running list of pending changes, started 2026-06-23 (`main`).

## 1. Re-gate batch-code release & application (parallelize)

**Intent (clarified 2026-06-23):** Batch coding — both *release* and *application* onto
stickers/pouches — must be **complete before pouch filling can start**. Release and application run
*early and in parallel* with the milling track (you're coding empty packaging), so coding is no
longer gated behind the flour being ready. Filling is the convergence point: it needs coding done
**and** the flour ready.

**Current state** (`backend/src/workflows/flour.ts`):
- `qm_release_batch_code` (seq 18) — `dependsOn: ['qm_flour_moisture_test']` (gated behind the
  intermediate-goods QC / sieving gate).
- `packer_code_all_pouches` (seq 22) — `dependsOn: ['qm_review_batch_code_photo']`. Already runs
  *before* `packer_fill_pouches` (seq 23) in sequence, but can't *start* until the moisture QC is
  done (via the release chain).

**Target state:**
- `qm_release_batch_code` → root-level task (no upstream dependency / starts with the job), runs in
  parallel with `qm_grain_inspection`. The sample-pouch print → photo → QM-review loop (seq 19–21)
  continues to hang off release.
- `packer_code_all_pouches` → decouple from the milling/sieving/IG-QC chain so it can run in
  parallel with the milling track; it depends only on the batch code being released (and the
  sample-pouch review — see open question). It does **not** wait for the flour.
- `packer_fill_pouches` → add a dependency on `packer_code_all_pouches` (coding complete) **in
  addition to** its dependency on flour readiness (`qm_flour_moisture_test` / IG-QC). Filling is the
  convergence of the coding track and the milling track. Sequence stays code → fill → seal.

**Open question:** Does `packer_code_all_pouches` still gate on the sample-pouch QM review
(print → photo → `qm_review_batch_code_photo`), or only on `qm_release_batch_code`? (Confirm; minor.)

## 2. Create Challan page doesn't pull jobs whose dispatch step is completed (bug)

**Symptom:** Jobs that completed the dispatch step in the workflow don't appear in the Create Challan
job list.

**Root cause** — the eligibility query in `backend/src/routes/challans.ts:25`:
```ts
const filter = { orgId, status: 'completed', dispatchState: { $ne: 'dispatched' } }
```
This has two problems:

1. **`status: 'completed'` is never set on a real job.** Walking the workflow, the final packing
   task `packer_box_and_carton` (`taskEngine.ts:205`) only writes `packedUnits` / `cartonCount` —
   it does **not** set `status: 'completed'`. The only place a `ProductionJob` gets
   `status: 'completed'` is the seed (`seed-m6-challan.ts:15`). So for real production jobs the
   eligible list is effectively always empty.
2. **Two competing dispatch paths.** Completing the in-workflow `dispatcher_dispatch` task
   (`taskEngine.ts:262`) sets `status: 'dispatched'`, while the M6 Challan flow
   (`challans.ts:134`) sets `dispatchState: 'dispatched'`. The Create Challan page treats the
   challan as the *action that dispatches* (it wants packed-but-not-dispatched jobs), but the
   workflow also has its own dispatch task. So once you finish the dispatch task, the job is
   `status: 'dispatched'` and excluded from challan eligibility.

**Design question — RESOLVED by #10:** the challan **is** the dispatch action. The workflow ends at
Box & Carton and the `dispatcher_dispatch` task is removed. So fix eligibility to key off *packing
complete* (e.g. `packer_box_and_carton` done / `packedUnits > 0`) rather than the never-set
`status: 'completed'`. See #10 for the full change.

Either way, the `status: 'completed'` filter is wrong as written.

## 3. Siever task cards disappear at each sub-step (bug)

**Symptom:** In the siever account, task cards disappear after each sub-step is completed.
Refreshing the screen brings the cards back. (Not yet investigated.)

## 4. Receiver phone number field — make optional, move to Challan form

In the dispatch task today the receiver phone number is **required**
(`DispatchForm.tsx:28` — `canSubmit = … && !!receiverPhone.trim()`). **Decision (2026-06-23):**
since #10 removes the dispatch task and the challan becomes the dispatch action, **move receiver
phone onto the Challan creation form and make it optional**. Implement as part of Workstream A / #10.

## 5. Make lot entry mandatory in grain inspection step

**✅ SHIPPED 2026-06-23 → prod** (WS-0, commit `f94c75f`).

In the grain inspection step, lot entry should be mandatory. Right now it appears to be optional.

## 6. Release Batch Code: shelf life instead of expiry date, add packing date

In the Release Batch Code step (`ReleaseBatchCodeForm.tsx`):
- Add a **packing date** field — a **specific QM entry field** (entered by the QM, **not** deduced
  by the system).
- Replace the **expiry date** input with a **shelf life** input. The system derives
  **expiry = packing date + shelf life** (decision 2026-06-23). Mfg date stays as-is.

## 7. Batch-coding application: show mfg date, expiry date, MRP (not just batch code)

In the batch-coding application task, the batchcode display only shows the batch code.
Manufacturing date, expiry date, and MRP don't display — they should all be shown alongside the
batch code (these are released by the QM in the Release Batch Code step, see #6).

## 8. Remove "who logged this" inputs — auto-capture the logged-in user

**✅ SHIPPED 2026-06-23 → prod** (WS-0, commit `9aa9c17`). Done for `BoxCartonForm` +
`IncrementalCountLogger` (fill/coding). Other manual loggers, if any surface, follow the same pattern.

Many tasks currently ask "who logged this" as a manual field. Remove these inputs and have the
system record the logged-in user's name automatically in their place (across all tasks that ask it).

## 9. Box & Carton task: also show total packed-and-sealed quantity

**✅ SHIPPED 2026-06-23 → prod** (WS-0, commit `9aa9c17`). Shows the sealed total
(`packer_seal_pouches` tally) as "packed & sealed: N units available to carton".

In the Box & Carton task, the system shows the total quantity expected per the PO, but it should
*also* show the total quantity packed and sealed. Without it, there may be confusion on the floor.

## 10. Workflow ends at Box & Carton — remove the dispatch task (challan owns dispatch)

The `dispatcher_dispatch` task competes with the Challan page (added later). Resolve in favor of
the challan: the production workflow should **complete at the Box & Carton stage**, and the
separate dispatch task should be removed.

At workflow completion (after Box & Carton), display a message:
> Congrats! Job completed. Ask supervisor to provide the Challan and dispatch the goods.

**This resolves the design question in #2** — option (a): the challan *is* the dispatch action.
Knock-on changes for #2: with no `dispatcher_dispatch` task, nothing sets `status: 'dispatched'`
on its own; challan eligibility should key off Box & Carton completion (packing done) instead of
`status: 'completed'`. Box & Carton completion should set whatever terminal job state the challan
eligibility query reads.

## 11. PO creation overhaul (dates, multi-step ingest, re-ingest, delete)

**11a. Dates — stop parsing PO dates; force two explicit dates.**
- The PO parser should **not** fetch/extract any dates from the PO document.
- The user must be **forced to provide** two dates:
  - **PO expiry date**
  - **PO dispatch target date**
- Across all displays and logic app-wide, **only the PO dispatch target date** should be used — no
  other date. Example: PO list views should show the **dispatch target date**, not the expiry date.
  (Audit every place a PO date is currently surfaced or used in logic and switch it to dispatch
  target date.)

**11b. Multi-step PO upload.**
- Step 1: ingest button (as today) to parse the PO → then present **Create PO** or **Discard**.
  - **Discard** → PO is discarded.
  - **Create** → system creates the PO in the system.
- After a PO is created, the system should **prompt the user to create jobs** from the PO.
- Provide an option to **delete POs and their associated jobs**. If any tasks have been completed in
  a job, the system should **warn** but still let the user delete the PO and its jobs.

**11c. Re-ingesting an existing PO.**
- If a PO is re-ingested, its associated jobs should be **overwritten** (with a warning) —
  **no duplicate jobs**.
- The system must warn that **any job progress against that PO will be erased** when re-ingesting an
  existing PO.

## 12. Inventory adjustment across all stock types

Every stock type should have an option to **adjust current inventory**.
- Both **increase and decrease** of stock must be allowed.
- Reason for the adjustment (required), one of: **Found stock**, **Lost stock**, **Data Correction**,
  **Damaged**, **QC Failed**.

**Scope decision (2026-06-23):** apply to the three stock types that have on-hand tracking today —
**Raw materials, Intermediate goods, Packing materials**. **Finished goods is deferred** (no
finished-goods on-hand model exists yet — `SkuCatalogPage` is config only). Finished-goods inventory
tracking is a prerequisite, captured as #20.

Existing infra to reuse/extend: Intermediate goods already has `StockAdjustment`
(`models/StockAdjustment.ts`, signed `deltaKg`, reasons `found_stock|spillage|write_off|correction`)
via `POST /stock/adjustments` and the `StockView` AdjustmentPanel. Raw materials has
`RawMaterialLedger` reason `adjustment`; packing has `MaterialLedger` (`stock_in`/`write_off`).
Unify the **reason set** to the five required reasons across all three.

## 13. Consolidate "raise PO" into a single menu link

In the menu, consolidate raising POs into **one link**. Inside the link, ask what the PO is for:
**raw material**, **repacking**, **outsourced**, or **packing material**.

## 14. Rename menu item "Ingest Purchase Orders" → "Review Purchase Orders"

**✅ SHIPPED 2026-06-23 → prod** (WS-0, commit `da22b09`).

Relabel the menu item **Ingest Purchase Orders** to **Review Purchase Orders**.

## 15. Include originating PO number in job names

**✅ SHIPPED 2026-06-23 → prod** (WS-0, commit `9aa648e`). PO number shown on single-job task cards;
merged miller/siever run cards (multi-PO) intentionally excluded.

Job names should include the **PO number** they emanate from. Without it, jobs are hard to identify
in My Tasks — especially when many POs and jobs are active simultaneously.

## 16. Build a Track Progress page (per active PO)

Build a **Track Progress** page showing progress for each active PO. Choose a fitting visual system
(progress bar, pie chart, etc.) to convey completion per PO.

## 17. Update Packing Stock via invoice PDFs (like raw materials)

Packing Stock should also be updatable by ingesting **invoice PDFs**, the same way raw materials
stock is updated today.

## 18. Move "Vendor Invoices" out of the menu into the Raw Materials Stock page

Remove the **Vendor Invoices** link from the menu. Instead, surface it **inside the Raw Materials
Stock page**, where the user gets two options to add raw material stock: **manual** and **using
invoice PDFs**.

## 19. Packing Material stock addition should mirror raw materials

Packing Material stock addition should mirror raw material stock addition: **no separate menu link**,
but offered as part of the same two options inside the Packing Material Stock page — **manual** and
**invoice PDF**. (Pairs with #17.)

## 20. (Backlog / future) Build finished-goods inventory tracking

There is **no finished-goods on-hand tracking** today — `SkuCatalogPage` is config only (client SKU →
product mapping); finished goods aren't carried as stock. To support adjusting finished-goods
inventory (#12) and broader FG visibility, build a finished-goods stock model: packed units per
SKU/batch, incremented at Box & Carton, decremented on challan/dispatch, with its own stock page.
**Deferred** — prerequisite for finished-goods adjustment. Not scoped in the current plan.

## 21. User skills → task affinity + intentional My Tasks ordering

Two linked enhancements.

**21a. Assign skills to users (Users & Roles page).**
- In **Users & Roles** (`/admin/users`), allow assigning chosen **skills** to a user — e.g.
  *milling, sieving, batch-coding, filling, sealing, cartoning, cleaning*.
- Skills map to **task types**. Skills are an **affinity/preference layer, orthogonal to roles**:
  roles remain the hard gate on what a user *can* do (`canDoTask`); skills only bias what surfaces
  first. (Especially useful inside the broad `packer` role, which spans coding/filling/sealing/
  cartoning — skills let you favor a packer's specialty.)
- New data: `skills[]` on the user (Firebase claim + Mongo user doc); a skill→taskType mapping.

**21b. Intentional My Tasks card ordering.**
Today the card order has no defined intent. Replace with an explicit, **deterministic** ranking
(decisions 2026-06-23):
1. **Actively-engaged job is pinned** — the job the user is currently progressing (has an
   in-progress task / recently acted, e.g. mid batch-code review: sending pics, awaiting the QM's
   code) stays **grouped and pinned** so its cards don't jump up/down as surrounding state changes.
   This is the outermost stability layer.
2. **Skill match trumps urgency** — among the rest, tasks whose taskType ∈ the user's skills sort
   **ahead of** non-skill tasks. (Confirmed: skill > due date, no debate.)
3. **Due sooner first** — within a tier, earlier due date first.
4. Deterministic tie-break (e.g. jobId + sequence) so the list does **not** reshuffle on each 30s
   poll.

**Resolved (2026-06-23):**
- Intent is **within-role specialization** (skills disambiguate a broad role like `packer`).
- Skills are **affinity/soft-boost only** — they never change `canDoTask` gating.
- **Cleaning is included** as a skill now, even though no cleaning task exists yet — a **cleaning
  checklist** is planned (may ride the same job/task rails or be separate, see #22). Assigning the
  cleaning skill now lets us identify good cleaners and route cleaning tasks to them when they land.

**Open (build-time, low stakes):** skill catalog fixed vs configurable; skill→taskType mapping
hardcoded vs config-driven (likely start hardcoded: milling→`miller_milling`, sieving→`siever_*`,
batch-coding→`packer_code_all_pouches`, filling→`packer_fill_pouches`, sealing→`packer_seal_pouches`,
cartoning→`packer_box_and_carton`, cleaning→TBD task).

## 22. (Backlog / future) Cleaning checklist

A **cleaning checklist** for the floor. Open whether it rides the existing job/task rails (a
cleaning task type with checklist items + media, reusing the checklist/coaching infra) or is a
standalone scheduled checklist independent of production jobs. Pairs with the **cleaning** skill in
#21 so cleaning tasks route to skilled cleaners. **Deferred** — captured so it isn't lost.
