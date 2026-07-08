# W4 — Merged Pack Card: implementation + browser-verification handoff

Branch `feature/w4-pack-merge`. Backend suite green, backend `tsc` clean, frontend `npm run build` clean.
**Not committed, not deployed.**

## What shipped (a–h all covered)

| Item | What | Where |
|------|------|-------|
| a/b/d | Merged **Fill + Seal + Carton** card: packer logs sealed pouches (+ pouch material) + total cartons, live reconcile via packs-per-carton | `frontend/src/tasks/forms/PackForm.tsx` (delegates to `BoxCartonForm` for in-flight jobs) |
| — | **Consumption rewiring** (highest risk): flour FEFO draw + repack draw + coded-vs-sealed leftover flag moved from `packer_fill_pouches` → the terminal Pack card, **gated on "job has no fill task"** so in-flight jobs never double-draw. TDD'd. | `services/taskEngine.ts` box_and_carton handler; tests `test-pack-merge-draw.ts` |
| — | **Fill-consumer fixes**: checkout reservation, WIP demand, blocked-task alarm, stranded-WIP, materials, durations, packtally upstream-cap | `availability.ts`, `stock.ts`, `taskBlocked.ts`, `poExpiry.ts`, `materials.ts`, `durations.ts`, `routes/packTally.ts`, `routes/tasks.ts` |
| d | Server-side reconcile: sealed-vs-cartons mismatch raises a `carton_reconcile_mismatch` alarm on completion | `taskEngine.ts`; tests `test-pack-merge-carton.ts` |
| e | Packs-per-carton admin editor | already built — `admin/SystemAdminPage.tsx` |
| g | Batch-code auto-suggest | already built on the **QM Release Batch Code** card — kept per your decision (no graph change) |
| h | Best-by **and** shelf-life shown to the packer | `frontend/src/tasks/forms/BatchCodeInfo.tsx` (added shelf-life days) |
| f | Carton count onto the challan (simple + pro-rata consolidated), shown on create + detail pages | `routes/challans.ts`, `CreateChallanPage.tsx`, `ChallanDetailPage.tsx` |

## Browser checks (please verify — I can't drive a browser here)

1. **QC non-blocking (the key HACCP behaviour):** pack a flour job on the merged card → the job reaches
   `completed` / dispatch-eligible **before** QC runs. Then have the QM **fail** QC Gate → job pulls back
   to `qc_hold` + critical alarm. Confirm a pass leaves it completed.
2. **Flour draws exactly once at Pack:** pack an in-house job → the intermediate-flour lot ledger draws
   the sealed kg exactly once (not zero, not double). Trace it on the lot/traceability view.
3. **Merged card UX:** sealed-pouch logger (with pouch material), seal-integrity checklist, cartons +
   units/carton; reconcile line warns on mismatch; submitting an unreconciled count raises the supervisor
   alarm.
4. **Carton config drives reconcile:** set packs-per-carton in System Admin → the card pre-fills
   units/carton and reconciles against it.
5. **Challan cartons:** dispatch a packed job → cartons appear on Create Challan + Challan detail.

## Deliberate scope calls (flagging for your call)

- **Skill gate:** the merged card is gated by the **`cartoning`** skill only. Packers who previously did
  only fill/seal will **no longer see the Pack card** unless they have `cartoning`. Update packer skills,
  or tell me and I'll widen the gate.
- **Fill-method (machine/manual) routing is retired for new jobs** (there's no standalone fill task to
  stamp). In-flight jobs keep it. If you want machine/manual benchmarking on the merged card, that's a
  follow-up (needs a Pack-card machine benchmark + skill affinity).
- **Pack-card duration estimate** = 25 min setup + 0.18/unit (rough fill+seal+carton combined). Calibrate
  via the rate config once you have real numbers.
- **Stale dev seeds:** `seed-besan-checkout-demo.ts`, `seed-blocked-fill-demo.ts`, `seed-pm-test.ts`,
  `seed-stock-test-data.ts` still create `packer_fill_pouches` tasks. Use `seedDemoData` (SH-D3 is a
  merged Pack card at the flour gate) for browser testing instead; I left the standalone seeds untouched.

## In-flight safety (jobs mid-packing at deploy)

Graph merge drops fill/seal from **new** jobs only; in-flight jobs keep their fill/seal tasks + handlers.
`PackForm` detects in-flight via the presence of a seal tally and renders the legacy `BoxCartonForm`.
Backend guards (consumption, availability, packtally cap, materials) all key off "does the job have a
fill task" so nothing double-draws or double-deducts during the transition.
