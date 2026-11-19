# Task Planner: Dispatch and Work tabs

Mock: https://claude.ai/artifact/CaXutSuNmHa1EsvqCrMPvR (board 1). The numbers and PO numbers in it are samples.

## Why

The planner has no at-a-glance view, feels overwhelming, and works one product at a time, so nobody can tell what is pending or forgotten. Daily entry across so many tasks and people is too heavy.

## Approach

Add two tabs beside the existing ones. They read and write the same `PlanCell` rows, so nothing is entered twice. By product and By person stay for now and are removed once the new tabs have proved themselves.

## Dispatch tab

One view, with no Plan/Actual switch and no expanding product rows.

- **Rows:** every product with an order in the 7-day window, grouped by family. Family rows collapse and have their own colours.
- **Columns:** Ordered, Planned, Shipped, Still to plan, Still to deliver, then the 7 days.
- **Cells:** `shipped/planned`. Today and later are editable (the `dispatch` step's `plannedUnits`). Past days are locked. Shipped comes from challan records via `shippedLines`, as it does today.
- **Entry:** `=` takes the balance, `24+24=` adds up, arrows and Enter move.
- **Order tags:** client and quantity on the due date, red if not enough is dispatched by then. Hover shows PO numbers, selectable and copyable.
- **Still to plan:** the largest shortfall at any order date from today on, or overall if an order was already missed. Past days count what shipped; today counts the higher of plan and shipped.
- **"Work not covered" tag:** a product's Work is short or too late. Clicking it opens that product on the Work tab.

### Filters and sorting

- **Channel:** checkboxes, only channels with POs in the window.
- **Status:** exclusive groups. Planning: None yet, Part planned, Fully planned. Shipping: Not shipped, Part shipped, All shipped, Missed (Missed overlaps the others).
- **Product:** type-ahead.
- **PO:** checkboxes grouped by due date, with PO counts. Ticking a date ticks all its POs. Searchable.
- **Dispatching on:** one date. Clicking a day heading does not filter.
- **Filter labels:** "Showing X of Y", a removable label per filter, and Clear all.
- **Sorting:** a column heading cycles biggest first, smallest first, normal.
- **Rules:** rows never vanish or re-sort while typing (filters use the list taken when clicked). Headers stay visible on scroll. Plant totals hide on any filter.
- **Numbers stay per product** under Channel and PO filters. Plans are per product, so a split can't be assigned to a PO.

## Work tab

Has its own Plan/Actual switch. All counts are entered here. Actual locks future days.

- **Sections, in work order:** Stickering, Batch-coding, Grinding, Mixing, Making, Filling (FFS), Filling (small machine), Filling (by hand). Each is coloured and collapsible, with Collapse all / Expand all.
- **Rows:** only products that need the task. Needed, Left, then one cell per day (`PlanCell` for that step and date).
- **Needed:**
  - Stickering and Batch-coding are seeded from PO quantities in the window and editable.
  - Other steps equal the planned dispatch total.
- **Placement:** nothing lands on a day automatically, except when someone presses Plan the week. **Changed 2026-11-19 (ops, filling only):** what a planned dispatch still needs filled is placed by the server on the last working day before it (org weekly offs and holidays skipped; not placed when that day has gone). These cells are the app's (`source: auto`) and follow the dispatch until a planner moves or types over one. See `services/plannerAutoFill.ts`. "Put all here" adds everything left in the visible rows of a section to one day, with undo.
- **Too late:** by some day, filling is behind dispatch, or a step is behind filling. Same day counts as on time.
- **Copy and paste:** copy from Needed (Shift+arrows or Shift-click for several rows) and paste into a day. Rows paste down and columns paste across, also from Excel. Keep Ctrl+Z from the live planner.
- **Filters:** Channel (shared with Dispatch), product search, Only what is left.
- **Hours row:** per section and day, turning orange over a configurable limit.

### Who row

One per section per day, by crew.

- **Input:** autofill from the roster, several names allowed, plus Same all week (which skips HR weekly offs).
- **Unknown names:** never added by a suggestion or by Enter. They open a pop-up with the cursor on Cancel, offering close spellings. Managers and supervisors can add, with no review.
- **Setup:** managers can rename a name (updates everywhere, including past days) and remove one (off suggestions only, past days keep it).

## Worker views

My Day and the Task sheet show the crew's list for each section the person is on. Printed charts stay.

Hand work also shows each person's even share, labelled as such ("about 305 each · crew total 610"), worked out on display and never stored. Any odd pack goes to the first name. Machine work has no split: the crew shares one count. Only crew totals are entered, and shares never appear as output in reports.

## Data changes

- **New `PlanCrew`** (`orgId`, `sectionKey`, `date`, `assignees`). Who is stored here and copied to `PlanCell.assignees` for that section and day, so existing views keep working. A cell created later inherits it.
- **New `PlanTarget`** (`orgId`, `ourSku`, `step`, `windowStart`, `units`). Holds edited stickering and batch-coding targets only.
- **Stickering and batch-coding** become per-product `PlanCell`s for new plans. Existing `PlanTask` counted rows stay as history and remain visible until the old tabs are removed.
- **`PlanCell.shares`** stays readable for old days. The new tabs never write it, so per-person planner counts stop for new plans.
- **Guests** keep the `name:<Name>` form. Rename rewrites assignees. A list of removed names hides them from suggestions.

## Rhythm

Plan the week and the Rhythm page keep working. Pressing Plan the week is an explicit action, so it may still place counts.

Decided: the rhythm sets only the Who row for Stickering and Batch-coding and leaves their per-product counts to the planner (it no longer writes one counted task a day for them).

## Build stages

Each stage is usable and testable on its own.

1. **Dispatch tab:** read endpoint, editable cells, tags and hover, filters, sorting, sticky headers.
2. **Work tab:** sections, Needed and targets, Plan/Actual, Put all here, copy and paste, too-late logic, "work not covered" link.
3. **Who row:** `PlanCrew`, autofill, new-name pop-up, Setup rename and remove.
4. **Worker views and rhythm:** My Day, Task sheet, printed charts, Plan the week.
5. **Later:** remove By product and By person; decide on the Progress tab.

## Workflow-change checklist

The planner is standalone and doesn't touch the task graph, so most of that checklist doesn't apply. Check reporting that reads planner steps: Progress, the Daily-Review-style counts, `plannerHours`.

## Known limits

- No choosing which PO a dispatch split belongs to.
- Stickers done ahead of orders aren't carried across windows.
- A missed dispatch replanned later can make Planned read higher than Ordered.
