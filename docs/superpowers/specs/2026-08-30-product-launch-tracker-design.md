# Product Launch Tracker — Design

**Date:** 2026-08-30
**Status:** Approved design, not yet planned or built
**Scope:** New lightweight module. One page, one collection, one route file.

## Problem

MillStory launches new products regularly — pancake mix, chilla, protein flour, makhana,
multigrain — and none of that work lives anywhere. A launch spans recipe formulation, sourcing new
inputs, costing, artwork, lab tests and FSSAI declarations, buyer sampling, and a first production
run. Today it lives in chat and memory, so nobody can answer *which launch is stuck, and on whom*.

MFlow already holds everything a launch *becomes* — but only after it lands. A finished product is
scattered across six config rows (`ClientSkuMapping`, `ProductConfig`, `MaterialBom`,
`CartonConfig`, `QualitySpec`, plus any new `RawMaterial`), created ad hoc in no fixed order. There
is nothing that tracks the months of work before that, and nothing that checks the six rows are
actually complete when a product goes live.

This module tracks the pipeline. It is an **NPD tracker**, not a config wizard — with one exception
at the very end, where it verifies the config the rest of MFlow depends on.

## What this is not

Deliberately excluded from v1:

- **No gantt, no inter-item dependencies, no critical path.**
- **No notifications, digest, or overdue sweep.** The compliance sweep pattern is a cheap bolt-on
  later if launches start slipping silently.
- **No structured ₹ fields.** Costing lives in an item's notes. Adding a `targetMrp` or `bomCost`
  number would pull in the whole money-gating rule (server-side role gating, analyst blindness,
  report surface) for no gain at this volume.
- **No editable templates.** The default checklist is a code constant.
- **No `ProductionJob` link for the pilot batch.** "Pilot batch produced" is a ticked box.
- **No kill/postmortem workflow.** A `killed` status and a notes field.
- **No quality_manager access.** Managers only, matching `routes/skuCatalog.ts`.

## The core decision: no launch-level stage

The obvious design gives each launch a current stage and shows a board of launches in stage
columns. **It does not work, because launch work is genuinely parallel** — artwork, lab testing and
buyer sampling run at once and any one can be the long pole. Two candidate rules were tested
against a real case (2x Protein Flour: artwork printed, pouches ordered, buyer approved, but one
sourcing checkbox open and a lab sitting on a shelf-life study for 18 days):

- *Earliest stage with an open item* → puts the card in **Sourcing**, three columns back, and pins
  it there indefinitely because nothing forces anyone to tidy a stale item. The board never moves.
- *Furthest stage with a done item* → puts it in **Listing**, two steps from live, showing green
  right up to the day the launch is missed.

Assigning the stage by hand was considered and rejected: a person should not have to maintain a
field the checklist already implies.

**Resolution: a launch has no stage at all.** The nine stages are columns on every launch's own
board, and each *item* belongs to a stage by definition — it comes that way from the template.
Nothing is computed and nothing is asserted. The question "which stage is this launch in" is not
answered because it is not well-posed.

Consequences, all of which reduce scope:

- No `stage` field on the launch; no derivation function; no ordering semantics to test.
- `n/a` stops being an edge case. Under a derived rule it had to be skipped so a launch would not
  jam; here a stage of all-`n/a` items is just a dashed grey column.
- The headline is a count — `12 of 16 done` — which is a fact, not a position.

## Data model

One collection, `ProductLaunch`, with the checklist embedded. At the expected volume (a handful in
flight, maybe a dozen a year) a separate item collection buys nothing.

```
ProductLaunch
  orgId          String, required, indexed
  name           String, required          // 'Ragi Pancake Mix 250g'
  targetChannel  String                    // free text: 'FirstClub' | 'D2C' | 'Blinkit'
  clientGstin    String, default null      // optional; links to the client
  ownerUid       String                    // overall DRI (Firebase uid)
  ownerName      String                    // denormalised for display
  targetLaunchDate  Date
  status         enum ['active','live','parked','killed'], default 'active'
  statusNote     String, default ''
  clientSku      String, default null      // set once the SKU exists; required to mark live
  grainVariety   String, default null      // ProductConfig.productKey, once known
  goLiveOverride { by, at, reason }        // recorded only when the config check was forced
  isTest         Boolean, default false    // master/config-like; purge never touches it
  items          [LaunchItem]
  createdBy, updatedBy, timestamps
```

```
LaunchItem (subdocument, _id: false)
  key            String, required          // stable slug, unique within the launch
  stage          enum STAGES, required
  title          String, required
  status         enum ['open','done','blocked','na'], default 'open'
  ownerUid       String, default ''        // set → a real MFlow user
  ownerName      String, default ''        // set alone → an external owner
  dueDate        Date
  notes          String, default ''
  blockedReason  String, default ''
  link           String, default ''        // drill-down target; see below
  completedAt    Date
  completedBy    String
```

Index: `{ orgId: 1, status: 1 }`.

**The owner pair is load-bearing.** Marketing and lab work belongs in this tracker, but the nine
seeded roles are all ops and there is no marketing role. `ownerUid` set means a real MFlow user;
`ownerName` alone means an external owner — *Sigma Lab (ext)*, *Zara (ext)*. No new role, no login
issued to anyone who does not otherwise need one.

**`isTest` note.** Per the repo's test-data convention, this is master/config-like data (like
`Vendor`, `PackingMaterial`), so it defaults `false` and the "Purge test data" sweep never touches
it. It is not job-linked and must not be added to `services/testData.ts`.

## Stages and the default template

`constants/launchStages.ts` — nine stages, ordered for display only:

```
concept · formulation · sourcing · costing · packaging · compliance · listing · pilot · live
```

Two placements are deliberate. **Costing precedes packaging**, because commissioning artwork before
the margin works is the expensive mistake. **Compliance is its own stage**, because nutrition panels
and shelf-life studies have external turnaround nobody controls and are the item most likely to be
forgotten and then block a launch by weeks.

`constants/launchTemplate.ts` — 17 seeded items, copied into the document at creation and freely
editable per launch thereafter:

| Stage | Items |
|---|---|
| Concept | Target channel & client agreed · Rough price point / margin target |
| Formulation | Bench trial done · Recipe fixed |
| Sourcing | Vendor + landed cost confirmed · Input samples received |
| Costing | BOM cost built · Margin approved |
| Packaging | Pack size & form decided · Artwork approved (FSSAI declarations included) · Pouch/label MOQ ordered |
| Compliance | Nutrition panel · Shelf-life study |
| Listing | Sample sent & buyer approval · Client SKU code issued |
| Pilot | Pilot batch produced & QC passed |
| Live | Config rows created + first commercial dispatch |

## Drill-down links

An item is a pointer to work that happens on another page, so items carry that page with them.
Clicking through from "Shelf-life study" should land on Lab Orders, not send the user hunting
through the nav.

The template declares an optional `link` per item. It is **copied onto the item at creation** —
same snapshot rule as the rest of the template, so editing the constant never rewrites a launch in
flight — and stored as an unresolved pattern. The server substitutes any `:clientSku` /
`:grainVariety` token from the launch at read time, not at seed time, because those values usually
arrive weeks after the launch is created. When the launch does not yet carry the value the token
stays unresolved and the link is omitted from the payload — an unlinked item is a normal early
state, not an error. Ad-hoc items added by hand accept a free-text `link` in the same field.

Targets, against the real routes in `App.tsx` (note `/config` and `/sku-catalog` are redirects; the
canonical paths are used):

| Item | Drill-down |
|---|---|
| Recipe fixed | `/intermediate-goods/config` — `ProductConfigPage` |
| Vendor + landed cost confirmed | `/raw-materials/config` |
| Input samples received | `/purchasing` |
| BOM cost built | `/materials/config` |
| Margin approved | `/reports/sku-profit` |
| Pack size & form decided | `/finished-goods/config` — `SkuCatalogPage` |
| Pouch/label MOQ ordered | `/purchasing` |
| Nutrition panel · Shelf-life study | `/quality/lab-orders` |
| Client SKU code issued | `/finished-goods/config` |
| Pilot batch produced & QC passed | `/quality` |
| Config rows created | the five config pages, via the go-live check's own links |

Concept items, "Artwork approved" and "Sample sent & buyer approval" have no MFlow page and stay
unlinked.

**Scope limit, stated plainly:** v1 links to the *page*. A focus parameter (`?sku=…`) is passed only
where the target page already reads one; teaching the other pages to accept and apply a filter is a
change to those pages, not to this module, and is phase 2. Overstating this now would produce links
that look precise and land on an unfiltered list.

A **code constant, not a model**. An editable template means a second CRUD surface, an admin page,
and a snapshot-versus-live problem, all to serve a list that changes twice a year. Following the
`ComplianceSchedule.checklist` idiom, items are snapshotted at creation, so editing the constant
never rewrites a launch already in flight. Promoting it to a model later is cheap.

## Colour rule

One rule, applied per stage, with no ordering in it:

> **any item blocked → red · else any item overdue → amber · else all items done → green · else plain · all items n/a → dashed**

That independence is what keeps the board honest. Read left to right it looks like progress; it
never claims to be.

## Marking a launch live

`POST /launches/:id/go-live` flips `status` to `live` — but only after verifying the config rows
this product needs actually exist. This is the one place the module can stop a half-configured
product reaching the floor.

Required rows depend on `ClientSkuMapping.productionMode`:

| Row | in_house | repack | outsourced |
|---|---|---|---|
| `ClientSkuMapping` (status `confirmed`) | ✓ | ✓ | ✓ |
| `ProductConfig` with a recipe, `needsReview: false` | ✓ | ✓ | — |
| `MaterialBom` for `clientSku` | ✓ | ✓ | — |
| `CartonConfig` for `packSizeGrams` | ✓ | ✓ | — |
| `QualitySpec` ≥1 active, `needsReview: false` | ✓ | — | — |

Notes on the checks:

- **`ProductConfig` "has a recipe"** means exactly one of `rawMaterialId`, `milledRecipe`,
  `blendRecipe` is populated — the model's own invariant. A stub with all three empty is not a
  recipe. `needsReview: true` marks an auto-created stub and does not count.
- **`QualitySpec` must be reviewed.** A row copied from another product carries `needsReview: true`
  and `evaluateReading` treats it as no spec at all, so an unreviewed limit must not satisfy the
  check — these numbers end up on a customer certificate.
- **Outsourced goods arrive finished**, so no recipe, BOM, carton or intermediate-goods spec applies.
- **`clientSku` must be set on the launch.** Without it there is nothing to check against; the UI
  prompts to link the SKU (normally available from the Listing stage onward).

Failure returns `409` with the list of missing rows, each with a deep link to the page that creates
it. Following the existing `possible_duplicate` idiom in `routes/skuCatalog.ts`, the operator can
resubmit with `force: true`; that path records `goLiveOverride { by, at, reason }` so a knowingly
incomplete go-live is auditable rather than invisible.

## API

`backend/src/routes/productLaunches.ts`:

| Method | Path | Purpose |
|---|---|---|
| GET | `/launches` | list, filtered by `status`; returns per-stage tone + counts |
| POST | `/launches` | create, seeding items from the template |
| GET | `/launches/:id` | one launch |
| PATCH | `/launches/:id` | name, owner, channel, target date, clientSku, status |
| POST | `/launches/:id/items` | add an ad-hoc item |
| PATCH | `/launches/:id/items/:key` | status, owner, due date, notes, block reason |
| DELETE | `/launches/:id/items/:key` | remove an item |
| POST | `/launches/:id/go-live` | verified transition to `live` |

No hard delete. `killed` is terminal, so a dead launch stays legible.

Access: `plant_manager` + `ops_manager`, matching `MANAGER_ROLES` in `routes/skuCatalog.ts`.

Per the repo's security rules: `orgId` from `res.locals.orgId`, `createdBy` from `res.locals.uid`,
explicit field allowlists on every write (no `...req.body`), and item updates as atomic
`findOneAndUpdate` with `arrayFilters` on `items.key` rather than read-modify-write.

## Derived read model

`backend/src/services/productLaunch.ts` — pure functions, no DB access, so they unit-test in
isolation:

- `stageTone(items, now)` → `'ok' | 'late' | 'blocked' | 'idle' | 'na'` per stage
- `launchCounts(launch, now)` → `{ done, total, open, blocked, overdue }`

Both are computed server-side and returned on the list payload so the page renders without
client-side date logic.

## UI

`frontend/src/launches/` — `LaunchesPage.tsx`, `LaunchBoard.tsx`, `LaunchItemSheet.tsx`,
`launchApi.ts`. Route `/launches`. Nav entry directly beneath `All To-Dos` in the **My Work**
section of `nav/navItems.ts`, gated to the two manager roles.

**One page, no detail view.** Each launch renders its full nine-stage board inline: a header row
(name, channel, owner, `12 of 16 done`, status badges, target date) above nine stage columns
carrying every item. Status tabs across the top — Active / Live / Parked / Killed.

Built on the design system in `frontend/src/ui/` and its tokens — `bg-surface` glass with
`backdrop-blur-lg`, `rounded-2xl`, `border-line`, the `accent`→`accent-2` gradient for the primary
action, and `Badge` for status pills. Theme-aware in both directions via the token set.

Stage column treatment, agreed from mockups:

- **complete** — light green: `good-band` header, `good-soft` body, `good-edge` border, item text at
  full-contrast dark green. Not grey and not faded; an earlier low-opacity version washed out
  against the lavender canvas.
- **open, not yet due** — plain glass, `ink-soft` labels.
- **overdue** — solid `warn` header band, `warn-soft` body, 3px glow.
- **blocked** — solid `bad` header band, `bad-soft` body, 3px glow.
- **n/a** — dashed border, `ink-faint`.
- A done item inside an amber or red column keeps neutral ink rather than going green on a pink
  ground.

Item exceptions read inline in the item text — *"Shelf-life study — Sigma Lab, 18d late"* — so a
healthy board stays quiet and only problems become wordy. Clicking an item opens a sheet for
status, owner, due date, notes and block reason.

A linked item carries a small `↗` affordance: the item text opens the sheet, the arrow navigates to
the target page, and the sheet repeats the link as a labelled button (*Open Lab Orders →*) so the
drill-down is reachable either way. Unlinked items show no arrow.

## Testing

`backend/src/test-product-launch.ts`, following the repo's `test-*.ts` convention:

- `stageTone` — blocked beats overdue beats complete; all-`n/a`; empty stage; item due today is not
  yet overdue.
- `launchCounts` — `n/a` excluded from both numerator and denominator.
- Template seeding produces 17 items with unique keys across nine stages.
- Link resolution — `:clientSku` / `:grainVariety` substituted from the launch; an unresolved token
  yields no link rather than a broken path; an ad-hoc item's free-text link survives round-trip.
- Item PATCH is atomic and scoped by `orgId`; a foreign-org id 404s.
- Role gating: a non-manager role is refused on every route.
- `go-live` — passes with the full row set per mode; 409s naming each missing row; rejects a
  `needsReview` `ProductConfig` stub and an unreviewed `QualitySpec`; outsourced needs only a
  confirmed `ClientSkuMapping`; `force: true` records `goLiveOverride`.

Backend `npx tsc --noEmit`; frontend `npm run build` (not `tsc --noEmit` — the build's `tsc -b` is
stricter and is the only gate that catches project-reference errors).

This module does not touch `workflows/flour.ts`, any task type, or any gating behaviour, so the
workflow-change checklist in `CLAUDE.md` does not apply.

## Phase 2 candidates

Not in scope, listed so they are not re-litigated:

- Overdue digest reusing the compliance sweep.
- A readiness panel showing missing config rows *before* go-live, not only at it.
- Linking the pilot item to a real `ProductionJob`.
- Promoting the template to an editable model.
- Teaching the drill-down target pages to read a `?sku=` focus parameter, so a link lands on the
  filtered row rather than the unfiltered page.
