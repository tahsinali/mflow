# Seq-22 Refinement + Per-Task Packing-Material Deduction — Design

**Date:** 2026-06-19
**Status:** Approved (brainstorm), pending implementation plan

## Problem

The packing flow has three coupled gaps around batch coding (seq 22, `packer_code_all_pouches`) and packing-material stock:

1. **The coded article is ambiguous.** The article being batch-coded is either a **sticker** (front/back label) or a **printed pouch**, but the system treats batch coding as a single generic step.
2. **All packing materials are deducted at the wrong time.** Today *every* BOM material (labels, pouch, everything) is deducted in one shot at the **fill** step (`packTally.ts:73`), regardless of when it was physically consumed. Stickers are consumed at coding; the pouch/jar at fill. Deductions must happen immediately after the task that consumes the material — not deferred to a downstream step.
3. **Partial-fulfillment leftovers are unhandled.** When a PO is only partly filled (e.g. 1000 ordered, flour ran short, 800 filled), the 200 coded-but-unfilled articles (bearing this job's batch code) are stranded with no reuse/discard decision.

Two supporting gaps surfaced during design:

4. **Stock is invisible to supervisors.** The `MaterialsView` exists but is reachable only via the plant-manager landing page; supervisors have no nav path, and low-stock alerts are inventory-manager-only.
5. **No ad-hoc PO.** PO creation is a par-based batch generator only; you cannot raise a PO for a single flagged item (so a flagged consumable cannot become an order), and supervisors are locked out of PO actions entirely.

## Scope

In scope: seq-22 article-type branch; per-task deduction engine; leftover handling; supervisor stock visibility + alerts; packer consumable flag; ad-hoc single-item PO + PO role-model change.

Out of scope: the sample-print → photo → QM-approve loop (seq 19–21, still tap-done placeholders); a `carton`/`box` material category (box & carton step deducts nothing for now); a `jar` category (jars are modeled as `blank_pouch`).

## Design

### 1. Packaging mode (derived — no new field)

Mode is inferred per-SKU from BOM categories:

- BOM has `front_label`/`back_label` → **sticker mode** (labels coded at seq 22 → applied → blank pouch/jar filled at seq 23).
- BOM has `printed_pouch` → **printed-pouch mode** (the pouch itself is coded at seq 22).

BOM config-time validation rejects a BOM that contains *both* a printed pouch and labels, or *neither* article category — keeping the signal unambiguous. No `packagingMode` field is stored (avoids a second source of truth that can drift from BOM contents).

### 2. Per-task deduction engine

Replace the single fill-time deduction with a fixed **category → consuming-task** map as the single source of truth:

| Category | Deducted at |
|---|---|
| `front_label`, `back_label`, `printed_pouch` | `packer_code_all_pouches` (seq 22) |
| `blank_pouch` (incl. jars) | `packer_fill_pouches` (seq 23) |
| `consumable` | **never auto-deducted** — manual flag only (see §4) |

Mechanics:

- The `packTally` POST handler deducts on **both** the code-step and fill-step entries (today only fill). For each entry it filters the job's BOM to the categories that map to *that* task, then writes negative `MaterialLedger` deltas for `count × qtyPerUnit`.
- **Printed-pouch single deduction falls out for free:** in printed-pouch mode the BOM has no `blank_pouch` line, so the fill entry debits nothing — the pouch was already debited at coding. No special-case code path.
- Backend validates that submitted `materialsUsed` categories are legal for the entry's task type (a fill entry may not debit a label; a code entry may not debit a blank pouch). Reject with `invalid_value` otherwise.
- The existing per-line **substitution** picker is preserved, scoped to the step's categories.

Frontend:

- `BatchcodeForm` (seq 22) shows "articles coded per unit" — the label/printed-pouch BOM lines — with substitution, and posts `materialsUsed` for those categories.
- `FillForm` (seq 23) shows only the `blank_pouch` line.
- Both reuse `IncrementalCountLogger`, fed a BOM slice filtered to the step's categories. The BOM fetch (`/materials/bom/:sku`) is unchanged; filtering happens client-side per step, and is re-validated server-side.

### 3. Leftover handling (partial fulfillment)

- **Trigger (automatic):** when the fill task is completed, compute `coded = Σ PackTally(packer_code_all_pouches)` and `filled = Σ PackTally(packer_fill_pouches)` for the job. If `coded − filled > 0`, raise a `SystemFlag`:
  - `type: 'packing_leftover'`, `severity: 'warning'`, `audience: ['inventory_manager']`
  - `payload: { jobId, batchCode, coded, filled, delta, materials: [{ materialId, qtyPerUnit }] }` — `materials` are the seq-22 (coding) materials so the reuse credit can be computed exactly.
- **Resolution (inventory manager chooses):**
  - **Discard** — an instruction to packers to physically discard the leftover articles. **No ledger change** (they were already deducted at coding). Records who/when + outcome on the flag.
  - **Reuse** — packers erase the old date and re-code with a new date, so the articles re-enter usable stock. **Ledger credits** `delta × qtyPerUnit` back to each seq-22 material (`MaterialLedger` `reason: 'leftover_reuse'`), exactly reversing that slice of the coding consumption. Records outcome on the flag.
- **Decision UI:** a leftover card in `MaterialsView` (now reachable by inventory_manager — see §4) listing open `packing_leftover` flags with Reuse / Discard actions.

### 4. Stock visibility & alerts

- **Supervisors** get full (non-read-only) access to `MaterialsView`: on-hand table, low-stock / projected-shortfall **banner**, and the ability to **raise** POs (see §5). Add `supervisor` to the `/materials/alerts` role gate. Add a **nav entry point** so supervisor *and* inventory_manager can reach `/materials` (today only plant_manager lands there). Stock-in / write-off / material config remain inventory + plant only.
- **Packers** get a one-tap **"flag consumable out of stock"** control on the packing card, wired to the existing `POST /materials/:id/flag-low` (already role-open to packers; only UI is missing). This is the sole stock signal for consumables.

### 5. Ad-hoc PO + role model

The existing flow (`/materials/po`) is a par-based generator that bundles low items by vendor — it cannot raise a PO for one specific flagged item. Add an **ad-hoc single-item PO path**: pick item + vendor + qty (and a "create PO from this flag" shortcut so a flagged consumable becomes an order line directly).

PO role model:

| Action | Roles |
|---|---|
| Raise draft (par-generator **or** ad-hoc single-item) + edit lines | supervisor, inventory_manager, plant_manager |
| Approve | inventory_manager, plant_manager *(managers — not supervisor)* |
| PDF / receive | inventory_manager, plant_manager *(unchanged)* |

This is a separation-of-duties model: supervisors raise, managers approve. (Note: approve currently allows plant_manager only; this widens it to inventory_manager too. Flag at review if approval should stay plant-manager-only.)

Reachability: add nav links so supervisor and inventory_manager can reach `/materials/po` (today linked only from `/admin`).

### 6. Data-model touchpoints

- **No new fields** on ProductConfig or BOM — mode and consuming-task are both derived.
- New `SystemFlag` type `packing_leftover`.
- New `MaterialLedger` reason `leftover_reuse`.
- BOM config validation rule (mode unambiguity: exactly one article-category family present).
- Reuse existing `SystemFlag`, `MaterialLedger`, `MaterialPO`, `PackTally` models.

## Testing

- **Unit:** category→task deduction mapping; printed-pouch debits exactly once; leftover delta math; reuse-credit reversal exactness; consumable never auto-deducts; BOM mode-unambiguity validation.
- **Integration:** code + fill tally entries produce correct ledger deltas; leftover flag raised only when `coded > filled`; reuse vs discard ledger effects; supervisor can raise a PO and a manager approves; ad-hoc single-item PO creation; supervisor blocked from approving.
- **Browser:** sticker-mode SKU and printed-pouch-mode SKU end to end; supervisor sees stock + banner + raises PO; packer flags a consumable out.

## Open Risks / Judgment Calls

- Carton/box material stays untracked (box & carton deducts nothing) — revisit if carton stock-outs become a problem.
- Widening PO approval to inventory_manager (from plant-manager-only) — confirm at review.
