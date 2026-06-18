# Worker Task Queue — Readability & Card Identity

**Date:** 2026-06-18
**Status:** Approved (design)

## Problem

The worker Task Queue (`/tasks` → `TaskQueue`) is the screen miller/siever/packer/dispatcher
stare at all shift. Three readability problems:

1. **No due-date separation.** The list is sorted by urgency, but nothing visually marks where
   "due now" ends and "can wait" begins, so at a glance you can't tell what must happen today.
2. **Cards are visually identical.** Every card looks the same, so in a high-volume queue they
   blur together and are hard to scan.
3. **Acted-on cards teleport.** Completing a task instantly reorders the list — the card vanishes
   and another slides into its place with no transition, disorienting the worker.

## Scope

**Worker Task Queue only.** Manager card lists (PO Monitor, Expired POs, Materials) are out of
scope. Three coordinated changes: a due-date divider, per-card color + a short stable task ID,
and an acted-on completion animation.

## 1. Due-date divider

Keep the existing urgency sort (`byUrgency` = `dueDate ?? jobId.deliveryDeadline ?? jobId.expiryDate`).
Partition the actionable list into two buckets and render **one** lightweight divider between them:

- **Due today** — effective due date is today (mill-local) or earlier (overdue).
- **Can wait** — effective due date is after today.

A task/run is bucketed by its effective due date; a consolidated `VarietyRunCard` uses the run's
`soonestDeadline`. The divider is a thin labeled rule (e.g. a dashed line with a "Can wait" label),
not a collapsible section. If a bucket is empty, its divider is omitted. Applies to both the
consolidated (`VarietyRunCard`) list and the per-task (`TaskCard`) list in `TaskQueue`. The
reopenable/waiting sub-lists are unchanged.

## 2. Card identity — color + short ID (no geometric shapes)

### Color accent
Each card carries a **left color bar + faint background tint** keyed to its grain variety. A stable
`varietyStyle(variety)` utility returns the palette (bar color, tint, ID-chip colors). It holds an
explicit map for the known varieties (sharbati, ragi, multigrain, bajra, besan, maida, mp-wheat,
jowar, khapli, sooji, wheat, foxtail-millet, barnyard-millet) and falls back to a deterministic
hash-of-variety → hue for anything new, so an unmapped variety still gets a consistent color.

### Short task ID
Each job carries a short, human-sayable, **stable** ID shown as a monospace chip on the card —
e.g. `SH-7` — so a worker can call it out ("grab SH-7") and re-spot it even after it moves.

- **Format:** `<variety code>-<daily sequence>`.
- **Variety code:** a 2-character code per variety (single letters collide — Sharbati/Sooji,
  Multigrain/Maida/MP-Wheat — so 2 chars: `SH`, `SO`, `MG`, `MD`, `MP`, `RG`, `BJ`, `BS`, `JW`,
  `KH`, `WH`, `FM`, `BM`). Derived deterministically from the variety key, with a fixed override
  map for the known set; admin-tunable is a later nicety, not in this spec.
- **Daily sequence:** a per-`(orgId, variety, mill-local day)` counter, starting at 1 each day.
- **Assigned at job creation** (both PO ingestion `POST /api/po/:id/create` and manual
  `POST /api/jobs`) and **persisted on the job** as `shortId`. It never changes for the life of the
  job, so it's identical on every device and stable as the card moves.
- **"Daily reset"** means the *numbering* restarts each day, not that a job's ID changes. A job
  created today keeps its `SH-7` forever. A straggler from a prior day can in theory share a number
  with today's work; the color + product line disambiguate — accepted, not worth a date suffix.

### Consolidated runs
A miller/siever `VarietyRunCard` aggregates several orders for one variety. The **card's identity is
the variety** (color + 2-char code, e.g. `SH`); the run card does not carry a sequence number. The
individual orders inside its expandable list each show their own job `shortId`.

## 3. Acted-on motion

When a task is completed from the queue:

1. The card immediately shows a green **"Done ✓" afterglow** in place (tinted background + the
   due-pill replaced by a "Done ✓" flag) and holds **~0.9s**.
2. The card then **collapses** — height → 0 with opacity fade — and the cards below **glide up**
   into the gap. No teleport.

Pure CSS transitions (max-height / opacity / margin); no animation library. The existing
`fetchTasks` refresh still runs after the server confirms completion; the animation is the visual
bridge over the reorder.

## Code shape

### Backend
- **`ProductionJob.shortId: String`** (indexed by `orgId`).
- A **short-ID assignment** helper, called from both job-creation paths
  (`routes/po.ts` `POST /:id/create` per line, and `routes/jobs.ts` `POST /`):
  `assignShortId(orgId, grainVariety, now)` → `"SH-7"`, using an atomic per-`(orgId, variety, day)`
  counter (a dedicated `Counter` collection `findOneAndUpdate({key}, {$inc:{seq:1}}, {upsert,new})`
  keyed `orgId:variety:yyyymmdd`, so concurrent PO-line creation can't collide).
- A **variety→2-char-code** map/derivation shared by the helper (backend owns the canonical code,
  since it builds the stored `shortId`).
- The API responses the queue already consumes (`GET /api/tasks/...`) include the job, so `shortId`
  rides along via the existing `jobId` population — confirm the task population selects it.

### Frontend
- **`tasks/varietyStyle.ts`** — `varietyStyle(variety): { bar, tint, idBg, idText }` (explicit map +
  hash fallback). Pure, unit-testable.
- **`TaskCard.tsx`** + **`VarietyRunCard.tsx`** — render the left color bar, tint, and the `shortId`
  chip (run cards show the variety code only).
- **`TaskQueue.tsx`** — compute the two buckets from the sorted list and inject the divider at the
  boundary; both the consolidated and per-task render paths.
- **Completion animation** — on a card's complete action, apply the afterglow class, then the
  collapse/removing class, then let `fetchTasks` reconcile. Keep it local to the card component.

## Testing

- **Backend:** assertion test for `assignShortId` — sequence increments per `(org, variety, day)`,
  resets across days, distinct varieties get distinct counters, and the 2-char code map covers the
  known varieties with no collisions. Atomic-counter behavior covered by sequential calls.
- **Frontend:** unit test for `varietyStyle` — known varieties return their mapped palette; an
  unknown variety returns a stable (deterministic) palette across calls. Bucket-partition logic
  (which tasks fall in "Due today" vs "Can wait") is a pure function and tested directly.
- The animation and visual rendering are verified in-browser by the maintainer.

## Out of scope

- Manager card lists (PO Monitor, Expired POs, Materials).
- Admin-editable variety codes/colors (derive deterministically now; make tunable later if needed).
- Date-suffixed IDs to fully eliminate cross-day straggler collisions.
- Virtualized/paginated rendering for very large queues (the divider + identity are expected to
  cover current floor volumes; revisit if lists grow past readability).
