# Dispatch Rebuild — Phase C (prod data cleanup + legacy-attribution retirement)

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:subagent-driven-development for Task 3 (code). Tasks 1–2 are one-time authorized prod-data operations, NOT code — run them only after explicit owner authorization, scoped to a single org, read-only audit first.

**Goal:** Remove the stray/duplicate challans left by the OLD dispatch flow, recompute affected jobs, and — once every surviving challan is single-PO tagged — retire the now-unnecessary per-PO attribution logic in `dispatchedForPo`.

**When:** AFTER the rebuild (Phase A+B) is browser-signed-off, merged, and deployed. This is a separate, explicitly-authorized step. Prod mutations require the owner's go-ahead each time.

## Global Constraints

- **Prod safety:** every operation scoped by `orgId: 'millstory-bangalore'` (the live org; `millstory-demo` is isolated — never touch it in the same query). The prod db is `mflow`; dev is `mflow_dev`. Read-only audit BEFORE any delete; show counts to the owner and get explicit approval.
- Prefer a scoped, auditable ts-node/tsx script over ad-hoc shell; print what it will delete before deleting.
- Backend `npx tsc --noEmit` clean; full suite green before Task 3 lands.

## Background (why the strays exist)

The old dispatch never truly closed a consolidated job (`full = single-challan-units >= packedUnits` was never satisfied for per-PO challans), so jobs kept reappearing in Create Dispatch and got re-dispatched — e.g. ~14 challans (drafts + a duplicate dispatched one) for the one run `MBFPO151601 + BLRPO119702`. The rebuild fixed the forward path; Phase C cleans the debris it left.

As of 2026-07-04, `mflow_dev` (copied from prod) held challans tagged with: **0 POs ×3, 1 PO ×23, 2 POs ×1, 3 POs ×1, 5 POs ×1**. The 6 non-single-PO challans (3 empty `poNumbers` + 3 multi-PO) are legacy combined lots / strays — the target of this cleanup.

---

### Task 1: Audit + delete stray/duplicate challans; recompute affected jobs

**Not code — an authorized one-time script.** Steps:

1. **Read-only audit** (scoped `orgId: millstory-bangalore`): list every challan whose `poNumbers` is empty or has ≥2 entries, plus every DRAFT challan, plus any PO/run with more than one dispatched challan per (poNumber, clientGstin). Group by run (`MBFPO151601 + BLRPO119702` etc.). Print: challanNo/_id, status, poNumbers, line jobIds, dispatchedUnits, dispatchedAt. **Show the owner; get explicit approval before deleting.**
2. For each affected run, decide the surviving set: keep exactly **one correct dispatched challan per member PO** (the one matching the actual shipment); delete the leftover DRAFTs and the duplicate DISPATCHED challans. When ambiguous, surface to the owner rather than guess.
3. **Delete** the approved set (scoped, logged).
4. **Recompute** `dispatchState`/`status` for every job referenced by a deleted challan, using the cumulative rule — call `refreshJobDispatchState(orgId, jobId)` (already in `backend/src/services/dispatchOps.ts`) for each. Verify no job is left `dispatched` without ≥ packed cumulative units, and none stuck `partially_dispatched` that should be open/eligible.
5. **Re-audit:** re-run the Task-1 audit query; confirm every surviving challan for the org is now **single-PO tagged** (`poNumbers.length === 1`). Record the counts. This is the precondition gate for Task 3.

### Task 2: Re-reconcile GRNs on changed challans

**Authorized script.** For any surviving challan whose lines changed (or whose PO's challan set changed), re-run the per-PO GRN reconciliation so received/MLOT recompute from the aggregate:

1. For each affected (poNumber, clientGstin), call `refreshCloseoutReconForChallan(orgId, challanId)` (in `backend/src/services/poCloseout.ts`) for its GRN-bearing challans.
2. Spot-check a known PO (e.g. `BLRPO119112`) end-to-end: ordered / dispatched / received / MLOT in Dispatch History match the physical paperwork.

---

### Task 3: Retire the legacy per-PO attribution in `dispatchedForPo` (code) — ✅ DONE 2026-07-07 (pulled forward)

**Status:** Done ahead of the cleanup at the owner's request (commit `refactor(dispatch): retire legacy per-PO attribution in dispatchedForPo`, full suite 482 green). The hard gate below was **intentionally overridden** — see the interim consequence.

**Interim consequence (until Tasks 1–2 run):** because this landed BEFORE the data cleanup, the ~6 remaining legacy challans (3 empty `poNumbers` + 3 multi-PO) are **no longer attributed** — they read **0 dispatched** for their POs in close-outs/History. This is acceptable because they are strays slated for deletion, and the implementation was made SAFE for the interim: only single-PO challans are credited, so a multi-PO challan can never double-count (the naive "credit full units to each named PO" trap was avoided). Tasks 1–2 still delete those challans; verify no *real* (non-stray) PO relied on one before deleting.

**Original precondition (now moot):** Task 1 step 5 would confirm **zero** surviving challans with empty or multi-PO `poNumbers`. Left here for the record.

**Why:** With dispatch quantity now human-entered per PO and every challan single-PO tagged, `dispatchedForPo` no longer needs to infer a PO's share. It currently keeps two attribution branches purely for legacy challans:
- multi-PO tagged challan → split its units across named POs by ordered share (`allocateWhole`, `backend/src/services/poCloseout.ts:101`);
- untagged (`poNumbers: []`) challan → split the job's untagged total by ordered share (`allocateWhole`, `:125`).
Once no such challans exist, both branches are dead code.

**Files:**
- Modify: `backend/src/services/poCloseout.ts` (`dispatchedForPo`; possibly remove `allocateWhole` if it has no other consumer)
- Modify: `backend/src/test-po-closeout.ts` (drop/replace the two legacy-attribution tests; keep the per-PO-tagged test)

**Steps:**

- [ ] **Step 1 — confirm no other consumer of `allocateWhole`:** `grep -rn "allocateWhole" backend/src --include=*.ts` (exclude tests). As of this writing its ONLY live uses are the two branches inside `dispatchedForPo`. If that still holds, `allocateWhole` + its unit test can be removed too; if a new consumer appeared, keep the export.

- [ ] **Step 2 — simplify `dispatchedForPo`:** collapse the body to: for each of the PO's jobs, sum the `dispatchedUnits` of lines on challans whose `poNumbers` **includes this PO** (single-PO tagged), plus the received value from those challans' recon lines. No `allocateWhole`, no untagged branch, no ratio scaling. Roughly:

```ts
// after loading jobs + jobIdSet + the DISPATCHED challans touching those jobs:
let units = 0, value = 0, received = 0, anyGrn = false
const challanIds = new Set<string>()
for (const c of challans) {
  if (!((c as any).poNumbers as string[] ?? []).includes(poNumber)) continue
  const recon = (c as any).grnReconciliation
  const reconByIdx = new Map<number, number>(((recon?.lines as any[]) ?? []).map(rl => [Number(rl.challanLineIndex), Number(rl.receivedValue) || 0]))
  ;(c.lines as any[]).forEach((l, idx) => {
    if (!jobIdSet.has(String(l.jobId))) return
    const u = Number(l.dispatchedUnits) || 0
    if (u <= 0) return
    units += u
    value += challanDispatchedValue([{ clientSku: '', dispatchedUnits: u, unitSellPrice: Number(l.unitSellPrice) || 0, gstRate: Number(l.gstRate) || 0 }], 'inter')
    challanIds.add(String(c._id))
    if (recon) { received += reconByIdx.get(idx) ?? 0; anyGrn = true }
  })
}
return { units: round2(units), value: round2(value), receivedValue: anyGrn ? round2(received) : null, challanIds: [...challanIds] }
```

- [ ] **Step 3 — tests:** remove the two legacy-attribution tests in `test-po-closeout.ts` (`...splits a shared/consolidated job by ordered share...` and `...matches a legacy challan via line.jobId when poNumbers is empty`), since those shapes no longer exist post-cleanup. KEEP `dispatchedForPo credits a PO-tagged challan to its own PO (no re-dilution across the run)`. Add a two-PO case: both POs dispatched on their own challans → each reads its own units.

- [ ] **Step 4 — verify:** `cd backend && npx vitest run src/test-po-closeout.ts src/test-po-closeout-hooks.ts src/test-dispatch-history.ts && npx tsc --noEmit`, then the full suite. All green.

- [ ] **Step 5 — commit:** `refactor(dispatch): drop legacy per-PO attribution now all challans are single-PO tagged`.

**Rollback note:** if a future ingestion path ever re-introduces multi-PO or untagged challans, this simplification must be reverted (or that path must tag per-PO). Document the single-PO-tagged invariant wherever challans are created.

---

## Verification (whole phase)

- No stray/draft/duplicate challans remain in the live org; every surviving challan is single-PO tagged.
- Every affected job's `dispatchState`/`status` reflects its cumulative dispatched vs packed.
- Dispatch History for the previously-broken runs shows correct dispatched/received/MLOT.
- Backend full suite green; tsc clean; `dispatchedForPo` simplified (Task 3) only if the hard gate passed.
