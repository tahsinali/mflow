# Decoupling the Jobs Workflow from Inventory

Status: **design agreed, no code written.** Branch `feat/workflow-decouple`, worktree
`~/code/mflow-workflow-decouple`.

## Why

Inventory accuracy currently depends on the floor completing a task graph every day. It doesn't
happen reliably, and when it doesn't, stock silently goes wrong. That is the wrong dependency.

The fidelity of our data sources, in order:

| Tier | Source | Why it's reliable |
|---|---|---|
| **Automatic** | Purchase orders → goods receipts | External counterparty documents. Arrive by email, parsed, reconciled. Nobody has to remember. |
| **High** | Dispatches / challans | Money depends on them. They get done. |
| **Low** | Daily jobs-workflow completion | Depends on a busy floor remembering to tap things. |

**The jobs workflow's job to be done is food safety, quality management, and traceability.** It is
not an inventory system, and inventory must not be crippled when nobody uses it.

Where it *can* help: it pre-fills inventory numbers. Those numbers are always editable by real
counted numbers.

## Principles

1. **Inventory authority order:** goods receipts > dispatches > derived (backflush) > physical count
   as tie-breaker > workflow (suggestion only).
2. **The workflow owns no stock number.** It may propose one; a human may always overwrite it.
3. **Manufacturing publishes events. Nothing reads its internals.** (See "The five events".)
4. **Every trace field is either `recorded` or `derived`, and says which.** A trace report never
   shows a blank section.
5. **Forward/authorising paths may block; backfill paths only flag.** The system must never refuse
   to record something that already physically happened.
6. **The floor's effort scales with actual ambiguity, not with volume.** One grain lot open →
   pre-selected, one tap. Two open → an explicit choice, because that is the only moment a human
   knows something the arithmetic cannot.

---

## Verified current state

Read from the code on 2026-08-25. Facts, not recollection.

### What already works

- **In-house flour jobs have no milling tasks.** `workflowFor('in_house')` returns
  `packingOnlyWorkflow` (`workflows/flour.ts:169`, `:105`). New jobs get four packing tasks only.
  Grain inspection / milling / trial PSD / sieving / moisture gate are drained legacy.
- **Milling is plan-driven and job-less.** `ProductionPlan` is `unique(orgId, day)` with
  `{variety, targetKg}` lines. `recordProductionRun` (`services/production.ts:107`) creates a
  job-less `SubLot` stamped with `grainLotId` + `grainLotAllocations`, and debits
  `RawMaterialLedger` immediately — validated (open, in-date, right material, no overdraw) before
  either write.
- **The two grain checks are split correctly.** Deep incoming inspection (moisture, foreign matter,
  COA, photos, pass/hold) lives on `GrainLot.qc`, written at inwarding — the automatic tier.
  Point-of-use check (odour/visual/note) lives on `SubLot.grainCondition`, written atomically with
  the run.
- **Multi-lot draws are already supported end to end.** `recordProductionRun` accepts a primary lot
  plus `extraGrainLots[]` with kg each; the UI pre-fills the oldest other lot with the shortfall
  (`frontend/src/pages/ProductionRun.tsx:416-460`).
- **Corrections are by superseding record, not overwrite** (`SubLot.correctionOf`, `reversedAt`).
  This is what an auditor wants and most homegrown systems get wrong.
- **The pack→flour-lot join is already a record.** `drawIntermediateFefo` writes a `SubLotLedger`
  row per draw: which flour lot, how many kg, which consuming job.

### The gaps

| # | Gap | Evidence |
|---|---|---|
| **G1** | Plan-driven milling has **no food-safety record** — no pre-clean, no in-run temperature/fineness, no post-clean, no equipment link. Those are written only by `routes/millRuns.ts` (`:167`, `:174`, `:219-229`), which requires a job. `tracePdf.ts:148-149` renders them blank. | `routes/production.ts` writes none |
| **G2** | **Blend components still spawn old-style milling jobs**, live, today — full five-task graph. Same physical act runs two different ways depending on trigger. | `taskEngine.ts:149-153` → `provisionMilling.ts:41` → `taskEngine.ts:77` |
| **G3** | **Trace is job-keyed.** Resolves a code to a `ProductionJob`, then reads `SubLot.find({jobId})` and `RawMaterialLedger.find({jobId})`. Job-less lots never match; `SubLot.grainLotId` — the cleanest grain edge in the codebase — is never read. | `traceAssembly.ts:88-105`, `:138`, `:143` |
| **G4** | **The flour-pool draw only searches job-scoped lots.** It builds `jobIds` from `ProductionJob.find({grainVariety})` then filters `SubLot.find({jobId: {$in: jobIds}})`. Plan-milled flour is invisible → every pack completion raises a false `traceability_gap` flag ("no produced lots exist to trace it to"). | `intermediateConsumption.ts:37-39`, `:44`, `:49` |
| **G5** | `SubLotLedger.producingJobId` is `required: true`, so a draw from a job-less lot cannot be written even once G4 is fixed. | `models/SubLotLedger.ts` |
| **G6** | **Batch-code suggestion is dead.** Default milling date = the job's earliest mill run; in-house jobs no longer have one → `defaultDate` null → `code` null → QM types an unverified date. | `routes/jobs.ts:200` |
| **G7** | **The system contradicts itself on the contract client's date basis.** `batchCode.ts:5` says PACKING date; `routes/jobs.ts:189` says both formats use MILLING date and returns `dateBasis: 'milling'`. Goods have shipped under this. | resolved below |
| **G8** | **Dispatch can silently fail to decrement finished goods.** `recordDispatch` is wrapped in `catch { console.error }` *after* the challan is saved dispatched and the receivable booked. And `finishedGoods.ts:134` writes `delta: -units` uncapped, with `if (!lot) return` above it — a silent zero-effect dispatch. | `routes/challans.ts:490` |
| **G9** | **Grain consumption on the legacy job path is best-effort.** Every call site is wrapped `catch { console.error(…'non-fatal') }`. Stock truth already rides on a path marked non-fatal. | `taskEngine.ts:286`, `:446`, `:524` |
| **G10** | **Extra-lot UI is reactive, caps at two lots, and is framed as a fault.** Miller is rejected first, then offered a top-up; only one extra row is ever seeded; orange warning styling teaches the floor that a two-lot run is something to avoid — which incentivises fudging the number to fit one lot. | `ProductionRun.tsx:416-460` |
| **G11** | **The lot pick has no physical verification.** A dropdown is a claim; a scan is evidence. Nothing links the pick to the physical sack. | — |
| **G12** | **No validation record, no stated backup/retention policy.** For a self-built system an auditor asks "how do you know it works?" The 320 test files are the evidence; they are not written up as an argument. | — |
| **G13** | **Backfilled entries are not visibly backfilled.** An undisclosed backdate makes an auditor distrust the whole system. | — |
| **G14** | `MillRun.jobId` is `required: true` — a food-safety record shackled to a commercial order. | `models/MillRun.ts:22` |
| **G15** | `millingOnly` means "make-to-stock milling job (no packing)" yet `deliveryDeadline` is `required: true` five lines below. A make-to-stock run has no customer and no deadline. | `models/ProductionJob.ts:20`, `:25` |
| **G16** | **Flour and finished-goods on-hand have no count mechanism.** They are the two stock domains that cannot be derived from purchase orders and dispatches. | — |
| **G17** | **Trace shows blanks rather than derived answers.** A blank grain section reads as "we don't know". A derived candidate set reads as a working document. | — |

---

## Target architecture

### Three objects, three lifecycles

Today `ProductionJob` is a commercial order with four milling fields bolted on. 45 of 212 backend
service/route files read it — and they are overwhelmingly **not** manufacturing: profit and loss,
purchase-order tracking, dispatch, payroll, productivity, demand, stock-out forecasting. What they
read is commercial identity (client, SKU, PO, target units, deadline, price, tax) plus three
numbers out of the factory (`packedUnits`, `milledTotalKg`, `status`).

So the seam is **not** "manufacturing versus everything else". It is:

1. **Order** — the commercial commitment. Client, PO, SKU, target units, price, tax, deadline,
   dispatch state. Stays exactly where it is. 45 files keep working.
2. **Production record** — what the floor physically did. Mill runs, flour lots, pack counts,
   quality readings, machine condition. Rebuilt.
3. **Trace lot** — the batch code as a first-class record, with two edges: flour lots in,
   challan lines out. New.

### The five events

Traceability today reads **eighteen** record types across every part of the system — the job, the
task timeline, mill runs, flour lots, cross-job draws, grain lots, three inventory ledgers, the
challan, compliance context, incidents, lab reports, two flag types, and the org. That is not a
module. That is a reader reaching into every module's private storage — and it is exactly why it
went blind when milling moved off jobs. It was reading *where things were stored*, not *what
happened*.

Invert it. Manufacturing **publishes**; traceability reads only what is published. This is the same
shape as the FDA's critical-tracking-event model, and it is deliberately free of any notion of a
job, a task, or a customer order.

| Event | Carries |
|---|---|
| **Grain taken into production** | which lot(s), kg each, when, who, point-of-use condition check |
| **Transformed** | input lot(s) + kg → output lot + kg, when, which machine, who, yield |
| **Observed** | one quality/safety reading: temperature, moisture, PSD, metal detection, cleaning done — value, limit, pass/fail, who, when, what it applies to |
| **Packed** | which flour lot(s) + kg → which batch code, units produced, when, who |
| **Held / released** | which lot, quarantined or cleared, why, by whom, when |

**The acceptance test for this boundary:** *could you throw manufacturing away and rebuild it, and
would traceability still work?* Today: no. With events: yes, provided the new module publishes the
same five.

### Inventory model

| Source | Gives | Effort |
|---|---|---|
| Purchase orders + goods receipts | Everything that entered — grain, packing material, additives, with supplier, batch ref, and incoming inspection | Automatic |
| Dispatches / challans | Everything that left | Automatic |
| **Backflush** — dispatched units × recipe × yield | Raw-material and packing-material consumption | Automatic |
| **Milling page entry** — grain in, flour out, from which lot | The grain → flour split, and the actual yield | One line per run |
| **Packing count** | The flour → packs split | One number per run |
| **Weekly physical count** of flour + finished goods | Re-anchors everything; corrects all drift | Manager, weekly |

The jobs workflow appears nowhere in that table. It may pre-fill the packing count. Nothing waits
on it.

**Why flour and finished goods need a count.** Purchase orders and dispatches together tell you the
*total mass* in the building with high confidence. They cannot tell you what *form* it is in —
grain in sacks, flour in bins, or packs on the shelf — because no external document observes the
moment of transformation. And grain→flour is not one-for-one (bran and choker come off), so even
the mass arithmetic needs a yield factor that drifts by grain and season. Two things reveal the
split: a production record, or a count. We use both.

**Weekly count, decided.** Enough to keep drift small, light enough not to be skipped. The count
screen pre-fills the derived number and the human overwrites it with the real one. A count that
contradicts the model re-anchors the timeline from that date forward.

### Traceability model

**Forward (pack → inputs).** A batch code resolves to a *set* of flour lots with quantities and
percentages, and through them to a set of grain lots. Not one lot. This is standard: a batch is by
definition the set of units produced under uniform conditions that we agree to treat as one for
recall purposes. Once flour is commingled it cannot be subdivided — a dairy's milk tank, a bakery's
silo, our flour bin, same physics. FEFO is an *allocation* rule, not a selection rule: asked for
800 kg with 500 in the oldest lot, it allocates 500 from A and 300 from B. **Reporting that as
"lot A" is a bug.**

Example output:

> Batch RGI10C6 — 800 kg flour, 800 × 1 kg units.
> Flour drawn from: lot A 500 kg (62.5%), lot B 300 kg (37.5%). *(recorded)*

**Backward (lot → customers).** Grain lot A → which flour lots → which batch codes → which challans
→ which customers. This direction is **exact even when the forward direction is a set**, and it is
the one that gets used in an emergency.

**Recorded versus derived.** Every field is labelled. When the miller recorded the lot, the answer
is *recorded*. When nobody did, it is *derived*, by this chain:

1. Batch code → date and product (the code carries both)
2. Product → which grain (from product configuration)
3. Goods receipts → when each lot of that grain arrived, and how much *(exact)*
4. Dispatches → how much grain was consumed, attributed to **the batch code's own date**, not the
   dispatch date — every challan line already carries the code, and the code carries its date, so
   the packing-to-shipping lag disappears
5. Draw that consumption oldest-first against the receipt history → a derived depletion timeline
6. Look up the code's date in that timeline → the candidate lot(s)

This rests on three assumptions that must be stated on the report: grain is genuinely consumed
oldest-first; the yield factor is roughly right; nothing was written off without record. A physical
count that contradicts the reconstruction re-anchors it.

**Because we buy when we're about to run out, exactly one lot is open for most of the month**, so
the derived answer is usually a single lot, widening to two only around a delivery overlap. As we
move into spices with long shelf lives and several lots permanently open, the derived shortlists
lengthen — and the miller's pick becomes proportionally more valuable, with no change to how the
system works.

**Never blank.** `grain: two candidate lots (derived from stock on the packing date)` is a working
document. An empty grain section is not.

### Batch code — decided

**Reserve flour at code release.** At the Release Batch Code step, the QM is shown available flour
by milling day (*ragi — milled Mon 10th: 800 kg; milled Wed 12th: 600 kg*) and picks which this run
packs from. The code is then **computed from that date, not typed**, and the fill is constrained to
what was picked.

- One decision per pack run, by a manager, on a step that already exists. Nothing lands on the floor.
- The printed format is unchanged.
- The date on the pack becomes true by construction instead of typed and unverified.
- If the reserved flour runs short mid-run, fall back the same way bought-in flour already does —
  record it, flag it, don't block it.

This makes the batch-code release step **the join point between milling and packing** — which is
precisely the seam that broke.

**Contract-client date basis: PACKING date** (G7 resolved). `dateBasis` becomes a per-client
configuration field with an explicit value, not two files disagreeing. Own-brand stays MILLING date.

---

## Phased plan

Each phase ships independently and leaves the system working.

### Phase 0 — Stop the bleeding

Small, independent, no design dependencies. Restores a working (if imperfect) trace immediately.

- **G4/G5** — flour-pool draw finds job-less lots; `producingJobId` becomes optional. Kills the
  false `traceability_gap` flag on every pack completion.
- **G3** — trace resolves job-less lots and reads `SubLot.grainLotId` for the grain section.
- **G8** — dispatch failure to decrement finished goods must not be swallowed after the challan is
  saved; cap the negative delta; a missing lot is an error, not a silent no-op.
- **G10** — extra-lot UI: detect the overflow as the miller types rather than rejecting on save;
  allow unlimited additional rows; neutral framing (*"this run used 500 kg from GRN-WH-003 and
  300 kg from GRN-WH-007"*), not a warning panel.

### Phase 1 — The boundary

The enabling move. Everything else gets cheaper after it.

- Define and publish the five events from the *existing* code paths — behaviour unchanged, but
  every fact now has a published form.
- Point traceability at the event log; stop it reading manufacturing internals.
- **G14** — `MillRun` no longer requires a job.
- **G15** — a make-to-stock milling run no longer requires a delivery deadline.
- Separate the order's commercial fields from execution fields. The three numbers finance and
  reporting depend on (`packedUnits`, `milledTotalKg`, `status`) keep being written.

### Phase 2 — Food safety back on the plan path

Closes **G1** without adding a task graph.

- Mill cleaning before and after → **scheduled upkeep records**, keyed to the machine and the day.
- In-run temperature and fineness → **hourly recurring records on the milling page**.
- Equipment link on production runs, so a reading attaches to a specific mill.

These attach to machines and clocks, not to jobs — which is why they survive the workflow going
unused, and why they're the right shape for an auditor.

### Phase 3 — Batch code and traceability

- Reserve-flour-at-release flow on the Release Batch Code step.
- **G6** — batch-code suggestion computed from the reserved milling day.
- **G7** — per-client `dateBasis` configuration; contract client = packing date.
- **G17** — recorded/derived labelling; the reconstruction chain; no blank sections.
- Mock-recall report, both directions, on demand.

### Phase 4 — Inventory authority

- Backflush engine: dispatched units × recipe × yield → raw and packing consumption.
- **G16** — weekly count screens for flour and finished goods: derived number pre-filled, human
  overwrites, count re-anchors the timeline.
- Variance flags where derived and counted disagree, or where a batch's output exceeds what its
  assigned lots could have produced.
- **G9** — remove the non-fatal swallowing on the legacy consumption path, or delete the path.

### Phase 5 — Blends, redone

Closes **G2**, and closes the *reason* blends keep diverging.

- Blend component replenishment goes to the daily mill plan, not spawned milling-only jobs.
- **Every change in this phase is walked through all four production modes** — in-house,
  repack, blend, outsourced — per the workflow checklist in `CLAUDE.md`. Blends diverge because
  that step gets skipped, not because the rule doesn't exist. Treat it as a gate, not a reminder.

### Phase 6 — Lot verification by scanning (~2 months out)

Closes **G11**. Upgrades the lot pick from *declared* to *verified*.

Built so it drops in with no rework — these three constraints apply from Phase 0 onward:

- **The existing lot id is the barcode.** No second identifier scheme.
- **The pick is a field that accepts typed or scanned input, with the dropdown beside it.** A
  scanner behaves like a keyboard; if a miller can type a lot id today, they can scan into the same
  box later. That is the whole integration.
- **The dropdown stays forever.** Torn label, flat battery, unlabelled sack — there must always be a
  manual path. Scanning upgrades the record; it never becomes the only way in.

The new work in this phase is **printing labels at goods receipt** — receive 40 sacks, print 40
labels there and then, while the lot record is being created.

### Phase 7 — Audit readiness

- **G12** — a validation record: what the system is supposed to do, evidence it does it (the test
  suite, written up as an argument), and how changes are controlled. Plus a stated backup and
  retention policy.
- **G13** — backfilled entries visibly marked as backfilled.

Note: there is no such thing as HACCP-certified software. HACCP certifies the plant and the food
safety plan. MFlow cannot certify us and cannot be certified — it can only carry the evidence, or
fail to. **The clause we would fail today is the mock recall**, which Phase 0 and Phase 3 fix.

---

## Acceptance tests

The design is done when all of these pass.

1. **The week nobody touched it.** No workflow task is completed for seven days. After the weekly
   count, grain, packing material, flour and finished-goods stock are all correct.
2. **The unused-workflow trace.** A customer enters a batch code from a PO whose workflow was never
   run. The report shows: pack details, dispatch, customer goods receipt, every input lot on hand
   with its full incoming inspection, mill condition from upkeep records, hourly temperature
   readings, any incident in the window, independent lab reports, and grain as a **derived candidate
   set** — clearly labelled. **No section is blank.**
3. **Mock recall, both directions, in minutes.** Pack → grain lots. Grain lot → every batch, challan
   and customer.
4. **Three-lot run.** A single milling run spanning three grain lots is recordable in one entry,
   without a rejection, without a warning panel.
5. **Multi-lot batch reports honestly.** A batch built from two flour lots reports both with
   quantities and percentages — never collapsed to one.
6. **Impossible genealogy is caught.** A batch whose output exceeds what its assigned lots could
   have produced raises a flag rather than silently rebalancing.
7. **Rebuild test.** Manufacturing could be replaced wholesale and traceability would still work,
   provided the replacement publishes the same five events.

---

## Open items

- **Yield factors per grain** — needed by the backflush engine. Derivable from historical milling
  records once Phase 1 publishes transformation events; until then, a configured default per grain.
- **Retention period** — how long records are kept. Typically shelf life plus a margin, often two
  years. Needs a decision before Phase 7.
- **Client-facing trace** — the client-access portal is parked
  (`docs/superpowers/specs/2026-08-21-client-access-scope.md`). This design assumes the trace report
  is internal for now; the recorded/derived labelling and no-blank rule are what make it safe to
  expose later.
