# Task Planner v2 — Weekly Rhythm: build plan

Mockup (agreed look + behaviour): `docs/superpowers/specs/2026-10-16-weekly-rhythm-mockup.html`.
Design decisions with Tahsin are in memory `mflow_planner_weekly_rhythm.md`; this file is how it is built.

## Decisions this build makes

1. **Storage stays per catalog code.** A `PlanCell` is still (ourSku, step, date). A *family* (Breakfast, Spices,
   Flours) is a grouping: `PlannerProduct.familyId`. The grid shows family header rows with the products
   (flavours) under them — the mockup's "total + flavour mix" cell is the same information, one flavour per row,
   and keeps every existing editing path (editor, paste, undo, actuals per flavour) unchanged.
2. **Rolls are their own planner row.** A client SKU mapping with `onRolls: true` (new boolean; `packForm` is
   used by jobs/stock so is not touched) puts its demand under the key `<ourSku>~roll`, e.g. NOICE Sharbati 5 kg
   on rolls is a different row from FirstClub Sharbati 5 kg in pouches. No PlanCell index change. A roll row never
   has stickering or batch-coding. Client Setup gets "All this client's products on rolls" (sets every mapping).
3. **Step order** is now stickering → batch-coding → grinding → mixing → filling → dispatch (pouch prep first;
   mixing may be the same day as filling). A product in a family takes its steps from the family; a product
   in no family keeps its own ticks, as today.
4. **The rhythm is the source.** `RhythmSlot` = weekday + family + step + done on (hand | FFS | small machine) +
   named people + fixed hours; or a routine task (text + people + hours). Edited only on the Rhythm page.
5. **Fill from rhythm** (`POST /api/planner/fill {start}`) runs the pure engine `services/plannerRhythm.ts` over the
   7-day window (days before today skipped). Filling drives: open demand, earliest due first, flavour kept in one
   run, never filled after its due date. Hand slots: hours × rate × people. FFS: machine hours, roll vs pouch
   rate by pack size, 30-min changeover per switch. Small machine: machine hours AND ≤ daily max packs; the rest of
   that day goes to the family's hand filling slot that day. Then pouch prep / mixing / grinding slots take what
   the fills need, on or before the fill day. What does not fit is overflow (returned + shown).
6. **Hand edits are never overwritten.** `PlanCell.source = 'rhythm'` marks engine output. A refill deletes and
   rewrites only rhythm cells without actuals; any edit through `applyPatches` clears `source` (= hand).
7. **Overflow on load** = the existing coverage check (filling short of a target) grouped by family, with the PO
   numbers, plus free hours per person before the due date as hints. Acting on it is a normal grid edit.
8. **Tasks without a product** (`PlanTask`): routine (from rhythm slots, same source rule) and material orders
   (a ticked Raw / Pack box on a family: owner = family buyer, date = tick day, needed by = day before the
   family's first filling in the window).
9. **Teams** (`PlannerTeam`): members + hours per weekday (0 = off; Sunday off for small items).
   **Buffer** (`PlannerSettings.buffer`): team + weekday + hours, shown kept empty.
10. **Machines are the two real ones**, not a generic engine: FFS (rates per pack size × roll/pouch, changeover) and
    the small machine (rate per pack size, daily max packs). Settings in `PlannerSettings`.
11. **Hours are computed server-side** for every cell (units ÷ rate ÷ people; machine cells = machine hours) and
    summed per person per day and per machine per day.
12. **PO hover:** target flags carry PO numbers only.
13. **Counts are entered by person on the Week board** (it is also the printed wall chart). A cell two people share is
    one count, shown on both rows; ✓ = as planned, a number = partly, ✗ = not done. Same PlanCell, so the grid's
    actual updates. The day sheet is the printed handout only. Tasks with no product live as the grid's last row.
14. **Progress** (`GET /api/planner/progress`): packed (filling counts) vs planned and dispatched (challans, by
    client; rolls on their own row) over yesterday / 7 days, and every open order's status — ready, on track,
    short X, or can't tell (a past day with a plan and no count; never guessed). `orderProgress` is pure + tested.
15. **Capacity from HR**: an employee's day = WorkerWage shift length, 0 on their weekly off day; team hours are
    only for people not in MFlow.

## Slices (commit each)

1. Backend models + settings/family/team/rhythm CRUD routes + roll split in demand + tests.
2. Engine `plannerRhythm.ts` (pure, heavily unit-tested) + `/fill` + `/tasks` routes + source rule.
3. Board: family grouping, hours per person / machine, overflow, PO numbers on flags, tasks, material boxes.
4. Frontend: Rhythm page (Rhythm / Families / Teams / Machines), SKU Catalog + Client Setup roll controls.
5. Frontend: grid grouping, Fill from rhythm, hours + machine strips, overflow panel, tasks, material boxes.
6. Outputs: day sheet (hours, tasks, count entry), weekly wall chart print.

Checks: backend `npx tsc --noEmit` + targeted `MONGOMS_VERSION=7.0.14 npx vitest run src/test-planner-*.ts`;
frontend `npm run build` + `npx vitest run src/planner`.
