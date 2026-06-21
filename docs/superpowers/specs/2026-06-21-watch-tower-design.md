# Watch Tower — Manager Operations Dashboard

**Status:** Design approved — ready for implementation plan
**Date:** 2026-06-21
**Owner:** Tahsin Ali
**Module:** Capability module (sits alongside M1–M6; consumes M2 Notification Bus for proactive alerts)

---

## 1. Purpose

A real-time operations **watch tower** for the plant manager and ops manager. Not a balanced-scorecard dashboard — a *posture*. Its single job is to **spot a delivery threat early enough to act on it.**

The manager's underlying goal: **deliver purchase orders on or before their deadline.** In MFlow a "PO" is a `ProductionJob` (it carries `poNumber`, `clientName`, `deliveryDeadline`). The watch tower answers, at a glance: *which POs are at risk, why, where is the plant jammed, and is my data even trustworthy right now?*

---

## 2. Design principles (the watch-tower posture)

These principles drive every downstream choice. They are not decoration.

1. **Watch buffer, not progress.** "% complete" lies. The master signal is **schedule buffer = time-to-deadline − work remaining.** A job 90% done with 2h to a 4h deadline is fine; a job 40% done due in 1h is on fire.
2. **Exception-first.** The screen is *dark when healthy*. Green is invisible; the eye is yanked to the one thing wrong. A tower that is always full of color trains the manager to ignore it.
3. **One constraint at a time (Theory of Constraints).** Plant throughput is governed by a single bottleneck at any moment. The tower *names* it rather than making the manager infer it from four equal-weight stage gauges.
4. **Aging, not counts.** A queue of 5 tasks all 10 minutes old is healthy flow; a queue of 1 sitting 4 hours is a stall. Every queue signal carries *age*, not just a number.
5. **Every alarm carries its reason and its owner.** "PO-123 at risk" is noise. "PO-123 at risk — packing task ready 3h, unassigned (Sonu)" is an order the manager can give.
6. **The tower watches its own eyes.** Data entry is manual; adoption is the biggest failure risk. A tower that cannot distinguish "all calm" from "nobody is reporting" is dangerously blind. **Data freshness is a first-class signal**, not an afterthought.

---

## 3. Detection model — what we can see, and how fast

### 3.1 The constraint that shaped this design

The existing schedule signal (`services/scheduling.ts` + `services/poMonitor.ts`) is **per-stage, per-calendar-day**:

- `computeStageDueDates` walks backward from the dispatch date in **whole working days**; all tasks in a stage share one `dueDate`, with no time-of-day.
- `classifyTask` flags `overdue` only when `dueDate < startOfToday` — so a stage slipping *today* does not register as behind until **tomorrow morning.**

This is fine for "am I on track this week," but blind to "is something going wrong right now." Meanwhile the task lifecycle timestamps (`readyAt`, `startedAt`, `completedAt`, `durationMinutes`) are **second-resolution and per-task**, but measure *flow* (work moving), not *deadline risk*.

The thing the manager most wants — *"this PO is quietly bleeding buffer right now"* — sits in the gap between the slow deadline clock and the fast flow clock.

### 3.2 The chosen approach: per-task expected-duration baseline (Option B)

Close the gap by giving the deadline clock hour-level resolution via **per-task expected durations**. This converts the day-grained "you're a day behind, tomorrow" into an intra-hour, per-task early warning: *"this task is running 40% over expected → it will eat ~2h of buffer."*

### 3.3 The buffer-burn math

One quantity rolls up from task → PO → plant:

- **`expectedMinutes` per `taskType`** — seeded with sensible defaults, editable by ops. **Snapshotted onto each Task at creation** so later config edits never rewrite history.
- **Projected finish (job)** = `now + Σ expectedMinutes of remaining (not-done) tasks on the critical path`, laid against working hours. The flour workflow is near-linear; sieving runs parallel to milling (`startsAfter`), so the critical path is treated as **milling → packing → dispatch**. The parallel sieving branch is not expected to dominate at MillStory's scale; if it ever does, the longest-path calc can be generalized later.
- **Buffer** = `deliveryDeadline − projectedFinish`, **in hours**:
  - `buffer < 0` → 🔴 **behind**
  - `buffer < safetyThreshold` → 🟡 **at-risk** (default **½ working day**, configurable)
  - else → 🟢 **on-track**
- **Bleeding task** = the remaining task most over its expectation, by priority: (a) overdue, (b) in_progress past `expectedMinutes × overrunTolerance`, (c) ready aging past `pickupThreshold`. This is the task the Threat Board names with its owner.
- **Constraint stage** = the stage with the highest combined **(WIP × queue-age)** across milling/sieving/packing/dispatch. Surfaced as one plain-language line.

### 3.4 Data freshness / staleness

A task is **stale** when it is `in_progress` with no update (no completion, and — for milling — no recent `inRunCheck`/`hopperLoad`) for longer than `expectedMinutes × staleFactor`. Staleness is the absence-of-expected-data signal that makes the tower robust to imperfect logging. It is both a tower pane and a proactive alarm.

> **Note on atomic tasks:** every stage except milling is a black box between "start" and "done" (only milling emits intermediate `MillRun` events). The staleness signal is therefore the primary intra-task visibility for sieving/packing/dispatch.

---

## 4. Adoption model (why the data will actually exist)

The tower is only as good as the floor's logging. The capture strategy, in priority order:

1. **Working = logging.** Tapping "done" is how a worker unlocks the next person (existing task-queue + handoff design). Completion is *required to advance*, so logging is a byproduct of doing the work, not a separate report. Logging must benefit the logger (gets my next task, proves I finished, stops people chasing me) — not only the watchman.
2. **PA/bell pulls named people, never broadcasts "log now."** The M2 Notification Bus addresses a *specific* next worker on handoff or due check-in ("Sonu — seal task is ready"). Each pull produces a timestamped log entry at the moment it is real. A periodic "everyone log every N minutes" broadcast is **explicitly rejected**: it back-dates and quantizes timestamps (poisoning the exact data Option B needs), diffuses responsibility, and becomes alarm-fatigue wallpaper.
3. **The tower rings on missing data.** Staleness detection (§3.4) converts non-adoption from *silent blindness* into a *visible, addressable exception*. We never assume 100% compliance; we make its absence loud.

---

## 5. Data model changes

### 5.1 New: `TaskDurationConfig`

```
{ orgId, taskType, expectedMinutes }   // editable in admin, seeded with defaults
```

Tiny per-org config table. Source of the `expectedMinutes` snapshot.

### 5.2 `Task` additions

- `expectedMinutes: Number` — snapshot at creation from `TaskDurationConfig`.
- `fidelity: { wentStale: Boolean, firstStaleAt: Date, clearedAt: Date }` — **set by the freshness sweep, zero worker action.** The minimal logging-fidelity hook: the atomic fact "this task went dark while owned by `assignedTo`."
- Reserve `pickupLatencyMs: Number` — computed once the M2 bus records the pull's `notifiedAt` (`startedAt − notifiedAt`). Field reserved now; populated when M2 lands.

### 5.3 Computed, never stored

Buffer, risk level, projected finish, bleeding task, and constraint stage are **computed on demand**. The only persisted derived state is the sweep's `stateSignature` (reusing the `poMonitor` dedup pattern) so proactive pushes don't repeat.

### 5.4 Logging-fidelity hook — deliberately minimal

The `fidelity` subdoc + reserved `pickupLatencyMs` capture the **atomic per-task facts** a future gamification module would aggregate per `assignedTo`. **No points, no leaderboard, no user-table changes now.** See §8 for why gamification is deferred and how it must be scoped if ever built.

---

## 6. Architecture & data flow

Decision: **hybrid** — simple compute-on-read screen + lightweight proactive sweep.

### 6.1 Read path (the live screen)

- One `GET /watchtower` aggregation endpoint returns the full tower state (all panes) for the caller's org.
- Frontend polls every ~30–60s. Always fresh on view, no new storage, scale-to-zero friendly.

### 6.2 Proactive path (acts when no one is watching)

- A lightweight **Cloud Scheduler sweep** (extends the existing `poMonitor` periodic pattern) runs every few minutes:
  - recomputes per-job risk + per-task staleness,
  - sets `Task.fidelity.wentStale` / `firstStaleAt` / `clearedAt`,
  - pushes **escalations only** (a PO newly crossing into behind/at-risk; a task newly gone stale) to the **M2 bus** (PA + bell),
  - dedupes via `stateSignature` so it never spams.
- If M2 is not yet shipped, the read-path tower is fully functional; only the proactive push waits on M2.

### 6.3 Engine isolation

All detection logic lives in a **pure `services/watchtower.ts`** (testable in isolation, mirroring `poMonitor.ts` / `scheduling.ts`): inputs are jobs + tasks + duration config + clock; outputs are the classified pane data. No DB or HTTP inside the pure core.

---

## 7. The panes (UI)

A single `WatchTowerPage`, exception-first (dark when healthy), gated to `plant_manager` + `ops_manager` (added to nav-registry under the manager landing).

1. **Horizon strip** — open POs vs deadlines (overdue · today · tomorrow · this week), colored by buffer. The 2-second scan of incoming.
2. **Threat Board** *(primary)* — POs sorted by **least buffer first**. Each row: PO · client · deadline · **buffer (hrs)** · current stage · **bleeding task + owner**. Empty board = the morning is won.
3. **Constraint callout** — one bold line: *"PACKING — 4 jobs waiting, oldest ready 3h 12m."*
4. **Pulse** — milling → sieving → packing → dispatch pipeline; each stage shows WIP count + queue-age heat. The body to the Constraint headline.
5. **Andon** — live alarms needing a human now, regardless of deadline: QC hold, blocked task, milling out-of-spec (`inRunChecks`), rush job just dropped, expired PO.
6. **Data-Freshness** *(first-class)* — tasks gone quiet (§3.4). Distinguishes "all calm" from "nobody's reporting." Surfaced to the manager privately; this is also the responsible "who's behind on entry" view (not a public board).
7. **Drill / Gemba view** — click any PO → per-task timeline (expected vs actual ready/started/completed), the current blocker, its owner, and how long it has been stuck.

---

## 8. Scope boundaries (YAGNI)

### In scope (v1)

- The 7 panes (6 + drill) of §7.
- The pure detection engine (`services/watchtower.ts`) of §3.
- `TaskDurationConfig` + admin editor; `expectedMinutes` snapshot on Task.
- Freshness sweep (Cloud Scheduler) + `fidelity` hook.
- `GET /watchtower` aggregation endpoint + polling page.

### Deferred (noted, not built)

- **Gamification.** A logging-*fidelity* recognition layer **may** earn its place after the tower runs for a few weeks and real logging behavior is observed. If ever built, it MUST: reward **logging fidelity (promptness/honesty/responsiveness), decoupled from work speed and quality**; use **streaks / personal improvement, not absolute ranking**; stay **private or positive/team-level — never a public "bottom performers" board.** Rejected outright: rewarding speed (corrupts timestamps; in a constraint system, speeding non-bottlenecks just grows WIP) and public bottom-ranking (in a ~10-person mill it is naming-and-shaming, and most variation is system-caused per Deming). The `fidelity` hook (§5.4) is the only thing built now.
- **Trailing analytics** — on-time-delivery %, cycle-time trends, yield charts. Autopsy tools, valuable monthly, useless at 7am. A separate small "scorecard" later, not the tower.
- **Learned-median durations** — `expectedMinutes` ships as seeded defaults; blending in a rolling median of historical `durationMinutes` per taskType comes later (hook is the editable config).

### Dependencies

- **M2 Notification Bus** — for the proactive PA/bell push only. The read-path tower works without it.

---

## 9. Testing approach

- **Pure engine** (`services/watchtower.ts`): unit tests with a fixed clock and synthetic job/task fixtures, mirroring `test-po-monitor.ts`. Cover: buffer classification at each boundary (behind / at-risk at exactly ½-day / on-track), bleeding-task selection priority, constraint-stage selection, staleness threshold, projected-finish on the critical path.
- **Sweep dedup**: `stateSignature` produces no duplicate escalation for an unchanged state.
- **Endpoint**: `GET /watchtower` returns correct pane shapes for a seeded multi-job org; role-gated to managers.
- **Frontend**: page renders empty/dark when all green; renders threats sorted by least buffer.

---

## 10. Open items for the implementation plan

- Concrete default values for `expectedMinutes` per `taskType` (seed table).
- Exact thresholds: `overrunTolerance`, `pickupThreshold`, `staleFactor`, sweep interval. (`safetyThreshold` decided: **½ working day**.)
- Whether `GET /watchtower` polling moves to RTDB push later (timers already use RTDB) — out of scope for v1, noted as a possible upgrade.
