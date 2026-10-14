# Task Planner — design

Status: **design agreed, no code written.** Branch `feat/task-planner`, worktree `~/code/mflow-task-planner`.
Clickable mockup (example data, agreed look and behaviour): `2026-10-15-task-planner-mockup.html` in this folder.
Live copy: https://claude.ai/artifact/48PGKU1RkYYFu4C7b9qApc

## Why

The manager has to tell every floor worker what to do each day. Today that lives in heads and WhatsApp. The
planner is a **daily** work plan: for each MillStory product with open Sales Orders, which sub-tasks happen on which
day, how many units, and who does them — then, as days pass, what was actually done.

**Standalone by decision.** The planner does NOT create, read or update production jobs/tasks, and moves no stock.
It reads Sales Orders, the SKU catalog codes, the employee list and attendance; it stores its own plan.

## Prerequisites (done 2026-10-15)

- Every confirmed client SKU (`ClientSkuMapping`) carries `ourSku` = one of **60 MillStory catalog codes**
  (`MS-SHARBATI-1KG`, `MS-VANILLA-PANCAKE-120G`, `NOICE-SHARBATI-5KG`, …). FirstClub / Hyperpure / Blinkit (BLR + HYD
  GSTINs) orders for the same product share a code → one planner row. NOICE is a separate product.
- Pending SKU queue cleared. Milling is NOT in scope (the Milling Planner covers it).

## Concepts

- **Product row** = one catalog code (`ourSku`) with open demand. Name + pack size come from the catalog code's
  mappings (label of any mapping; the spec's naming table lives in the one-off script, so store a display name).
- **Demand** = per Sales Order line: client brand, SO number, **remaining units** (ordered − dispatched, reuse
  `services/poDispatchDetail.ts` `getPoDispatchLines` / `dispatchedToPo`), and that SO's **dispatch target date**
  (`PoDraft.dispatchTargetDate`). Open Sales Orders = `status: { $in: ['review', 'created'] }` (same as `demandDashboard.ts` OPEN_STATUSES) —
  NOT only `created`: "Create" just builds production jobs, which the planner ignores, and most orders stay in
  `review`. `buffering` (60-min inbound hold) is excluded until it settles. Lines whose remaining is 0 drop out.
- **Sub-tasks**, fixed order: Mixing → Batch-coding → Stickering → **Filling/Casing** (one combined step) → Dispatch.
  Filling/Casing and Dispatch are **always on**. Mixing, Batch-coding, Stickering are **off until ticked** per
  product; the ticks are **remembered per catalog code** (next week starts with the same ticks).
- **Cell** = (product, sub-task, date) → planned units, assigned people (0..n), and — for today and past days —
  actual **done** units. Partial counts across days are normal.

## Data model (new collections, all `orgId`-scoped)

- `PlannerProduct` — `{ orgId, ourSku (unique per org), displayName, optionalSteps: ['mixing'|'batch_coding'|'stickering'] }`.
  Created lazily the first time a code appears. Holds the remembered ticks.
- `PlanCell` — `{ orgId, ourSku, step, date (local YYYY-MM-DD), plannedUnits, assignees: [userId], doneUnits (null =
  not entered), updatedBy, updatedAt }`. Unique `(orgId, ourSku, step, date)`. A cell with planned 0, no assignees and
  no done is deleted, not stored.
- `PlannerView` — `{ orgId, userId, lastOpenedAt }` for "order changes since last plan".

Security rules from CLAUDE.md apply: `orgId` / `updatedBy` from `res.locals`, explicit field allowlists, no body spreads.

## Permissions

- Edit plan, ticks, done counts: `plant_manager`, `ops_manager`, `supervisor`.
- Workers: read-only **own day sheet** only (their assignments for a date).
- Done counts are entered by the manager/supervisor in the grid (not by workers) — v1.

## Screen (see mockup)

- **Header**: title + tabs `Plan grid | Day sheet`.
- **Needs attention strip** (computed, nothing AI-generated), sections shown only when non-empty, max 4 lines each
  with "+N more"; clicking a line jumps to and expands that product; clicking a **heading filters the grid** to those
  products ("Showing only: … ✕ Clear"):
  - Overdue — a target date passed and dispatch for it isn't covered.
  - Actual counts not entered — past day with planned units and `doneUnits == null`.
  - Due in 3 days, nothing planned.
  - Today's staffing — assigned person absent today (from `AttendanceDay`), people present with nothing assigned,
    anyone with ≥3 tasks.
  - Order changes since last plan — new SO, quantity change, dispatch date moved since `PlannerView.lastOpenedAt`
    (with "Mark seen").
  - Removed by decision: "will miss a dispatch target", "behind from earlier days", the "needs attention view" toggle.
- **Toolbar**: search, filter (All / Still short / Due in next 3 days / Behind or missing actuals), Expand all,
  Collapse all, summary line, **ⓘ Colours** popover (the legend — not shown inline), Print plan.
- **Date bar attached to the top of the grid**: ‹ / Start date picker (any weekday) / end date / › — 7-day window;
  arrows move 7 days.
- **Grid**: rows = products (collapsible), sub-task rows under each; columns = the 7 dates. Sticky date header and
  sticky first column (grid scrolls inside its own box).
  - Products sorted by **total required units, largest first**; ties by name (never re-sorts while editing).
  - Product row: name, units + kg, one chip per SO ("Blinkit · 200 · due Fri 16"), and an amber **⚠ icon** when any
    active step can't cover a target (tooltip lists the steps). No text status, no "✓ covered".
  - "Also needs:" checkboxes for the optional steps, shown when expanded.
  - Each SO's dispatch target is a **red ⚑ flag** in that date's column ("⚑ FirstClub · 400"); a **missed** target is
    red, striped, darker outline, "· missed".
  - Sub-task row header shows the name only (no notes underneath).
  - Cell editor (popover): Planned units; "Actually done" (today and past only); **Assigned to = dropdown** (too many
    employees for buttons) adding removable chips, multiple people allowed; Clear / Done.
  - Cell colours: purple = planned (future / no actual yet); **green** done ≥ planned; **yellow** partly done; **red**
    nothing done; dashed grey = past day, actual not entered; red **outline** = planned after the last target.
  - Coverage maths: per step, walk targets in date order with cumulative demand; count actuals for past days (once
    entered) and plan for today onward.
  - Not forced to plan the whole week; past, present and future cells are all editable; nothing auto-moves — a
    shortfall is shown and the planner re-plans it.
- **Bulk entry (spreadsheet-style)** — typing every cell is too slow for 15–30 products × steps × 7 days:
  - **Selection**: click selects a cell; Shift+click selects a rectangle; Ctrl/Cmd+click adds/removes a cell.
    **Double-click, Enter or the bar's Edit** opens the cell editor (single click no longer opens it). Esc clears
    the selection. Selection spans the *visible* sub-task rows × visible days only.
  - **Copy / paste**: Ctrl/Cmd+C copies the selection (counts **and** people) and also writes a tab-separated block
    of counts to the system clipboard. Ctrl/Cmd+V pastes at the selection's top-left: if the clipboard text is what
    MFlow copied, cells paste with people; anything else (e.g. a block copied from **Excel / Google Sheets**) pastes
    as **counts only**. A single value pasted onto several selected cells fills them all. Rows are visible
    sub-task rows, so unticked steps and collapsed products are never written; overflow past the grid is skipped
    and reported. Paste never copies or overwrites `doneUnits`. Past-target pastes are allowed and show red.
  - **Selection bar** (fixed bottom, shown while cells are selected): count · Edit (single cell) · **Assign
    people…** (dropdown → chips; "Replace people already assigned" on by default, else add) · Copy · Paste · Clear
    (Delete key). Clear removes plan + people but **keeps any cell with an actual count**.
  - **Copy a day** (date bar): From day → To day, people always, "Copy counts too" optional; never copies actuals;
    overwrites the target day's people for each step the source day had assigned.
  - Every bulk action confirms with a toast ("Pasted 12 cells with people · 2 didn't fit").
  - Backend: a batch endpoint (`POST /planner/cells/batch`, ≤ ~500 cells, one write per cell, same allowlist +
    permission checks as the single-cell upsert) so a paste is one request, not N.
- **Day sheet**: pick a date → one card per employee with their tasks (count · step — product, "with X"). Everyone
  shows on screen; people with no work don't print.
- **Print**: Print plan = condensed grid (drops days, steps and products with no assignment), A4 landscape, repeated
  header row, a product never split across pages, black-and-white legible. Day sheet prints per person.
- **Unmapped SKUs**: a Sales Order line whose mapping has no `ourSku` shows as its own row marked "not in catalog".

## Out of scope (v1)

- Jobs/tasks/stock, milling, capacity/throughput suggestions, AI suggestions, worker self-reporting, notifications.

## Related follow-ups (separate branch, not this feature)

- Ingestion: when a new GSTIN of a known client sends a known SKU code, copy the confirmed sibling mapping
  (incl. `ourSku`) instead of an AI guess; stop re-proposing over existing pending rows; strip spaces in parsed codes.

## Verification

Backend `npx tsc --noEmit`; frontend `npm run build`; route tests for cell upsert/permissions/coverage maths; the
`verifier-ui` skill for the grid, editor, start-date change, heading filters, day sheet and print.
