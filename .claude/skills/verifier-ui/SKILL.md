---
name: verifier-ui
description: >
  Replay-able recipe for verifying MFlow's web UI end-to-end — boots the stack, logs
  Playwright into the real app per role, drives the 28-task flour workflow forms
  (grain inspection, mill/trial, siever sub-lots, QM PSD/QC gates), and captures
  screenshots + DB/API evidence. Use this whenever verifying, browser-testing, or
  smoke-testing MFlow frontend changes, role workflows, task forms, product config,
  the admin/purge screen, or any "does this actually work in the app" request for
  ~/code/mflow — especially when invoked by the `verify` skill, which auto-discovers
  `verifier-*` skills. Not for backend unit logic alone (use the repo's test-*.ts).
---

# MFlow UI verifier

The cold-start cost of verifying MFlow is auth: passwords are random at seed time and
unstored, and the Admin SDK paths for minting tokens / resetting passwords are blocked
locally (expired ADC, IAM Credentials API off, sandbox guards on account writes). The
path that just works is **form login with the real seeded passwords** the owner holds.
This skill captures that plus the form-interaction model so a run doesn't re-derive it.

## 0. Surface & evidence

The surface is the rendered app at `http://localhost:5173`. Evidence = screenshots
(`/tmp/mflow-shots/`) + the app's own visible text (dumped by the driver) + read-only
DB/API cross-checks. Don't substitute `tsc`/unit tests for running the app.

## 1. Boot the stack (non-destructive)

```bash
cd ~/code/mflow/backend  && npm run dev   # wait for "MongoDB connected" + "Server running on port 4000"
cd ~/code/mflow/frontend && npm run dev   # wait for Vite "Local: http://localhost:5173/"
```
Run each in the background and poll its log. Health: `curl -s -o /dev/null -w '%{code}'`
→ backend `/` returns 404 (no root route, that's fine), frontend `/` returns 200.
Backend talks to live MongoDB Atlas + the real Firebase project — booting is normal dev,
but see §6 before doing anything that writes.

## 2. Auth (the unlock)

Get the seeded passwords from the owner and write a creds file (gitignored location):

```bash
cat > /tmp/mflow-creds.json <<'JSON'
{ "tahsin@millstory.in": "...", "vedika@millstory.in": "...", "siever@millstory.in": "...",
  "miller@millstory.in": "...", "inventory@millstory.in": "...", "shobhit@millstory.in": "..." }
JSON
chmod 600 /tmp/mflow-creds.json
```
Roles → routes: `plant_manager`→`/admin`, `ops_manager`→`/ops`, everyone else→`/tasks`.
Emails normalize to lowercase. Delete this file when done (§7).

**Why not tokens?** Custom-token minting needs the IAM Credentials API enabled + a
Token-Creator grant; `updateUser` password resets are sandbox-blocked. Both are heavier
and were dead ends — only reach for them if the owner can't supply passwords.

## 3. Install Playwright + drive

Playwright isn't a repo dep. Install it once in a temp dir and run the bundled driver
from there (ESM ignores NODE_PATH, so run *from* the temp dir or copy the driver in):

```bash
mkdir -p /tmp/pw && (cd /tmp/pw && npm init -y >/dev/null && npm i playwright >/dev/null && npx playwright install chromium)
mkdir -p /tmp/mflow-shots
cp ~/code/mflow/.claude/skills/verifier-ui/scripts/drive.mjs /tmp/pw/
cd /tmp/pw && node drive.mjs <command> [args]
```

The driver (`scripts/drive.mjs`) logs in via the real form and exposes:

| Command | What it does |
|---|---|
| `complete <email> "<Task Title>" ['{"fail":true}']` | open the role's ready task, fill its form, submit, screenshot, dump resulting queue |
| `sieverun <email>` | full sub-lot flow on Sieve Run: add normal/coarse(+notes), edit, delete, `drumCount=0`→Save-disabled probe, complete |
| `reopen <email> "<Task Title>"` | reopen a recently-completed task; shows successor re-lock + form prefill |
| `config <email>` | `/config`: edit a PSD range + show audit history |
| `lotsizeAndRestore <email>` | `/config`: edit lot size 2→3→2 and restore the PSD range |
| `admin <email>` | `/admin`: show held jobs; **open but never execute** the close/purge gates |

Env overrides: `MFLOW_CREDS`, `MFLOW_SHOTS`, `MFLOW_APP`.

### Form interaction model (how the driver works, so you can extend it)
A task card: click its title to **expand** → if "Ready" click **Start Task** → an
in-progress **form** renders (registry: `frontend/src/tasks/taskForms.tsx`) → fill →
the form's submit button POSTs `complete`. Tasks with no registered form fall back to a
**Mark Done** button. Task titles come from `TASK_DISPLAY` in `TaskCard.tsx` (e.g.
`"Sieve Run"`, `"Trial Run (2kg)"`, `"QC Gate 1"`). To support a new task, add a filler
keyed by its title in `FILLERS` — mirror an existing one for the field types involved.

### In-spec PSD values (ragi default spec)
`425µm=0.05, 300=0.7, 212=7.5, 150=11, 118=13, passedThrough=67.5` → all 6 in range,
total recovery 99.75 → **PSD pass**. The driver uses these for Trial PSD and QC Gate 1.

## 4. Walking a fresh job

Jobs are created by API (no create-job UI), and only **pilot-mode** creation stamps
`isTest=true` (so purge can clean it later) — `seed-test-job.ts` does NOT. Create via
the API as `ops_manager`/`plant_manager`:
```bash
source ~/code/mflow/.claude/skills/verifier-ui/scripts/api.sh
OPS=$(idtok shobhit@millstory.in "$SHOBHIT_PW")
api POST "$OPS" /jobs '{"product":"Ragi Flour","productCategory":"flour","qty":50,"unit":"kg","grainVariety":"ragi","clientName":"VerifyCo","deliveryDeadline":"2026-06-30"}'
```
Flour order (first→last): Grain Inspection (QM, `dependsOn:[]` so immediately ready) →
Pre-Run Mill Clean → Mill Setup → Trial Run → Trial PSD (QM) → Log Hopper → Full Milling
Run → Post-Run Mill Clean → Sieve Setup → Confirm Mesh → Pre-Run Sieve Clean → Sieve Run
→ Log Choker → Moisture (QM) → … → QC Gate 1 (QM) → packer/dispatch. Drive each step with
`complete <role-email> "<Title>"`. A QC **fail** (`'{"fail":true}'`) on grain inspection
or moisture sets the job `qc_hold` and locks downstream — the gating mechanic.

## 5. Backend checks via API (`scripts/api.sh`)
Verify guards/validation without the UI — e.g. role-guard on sub-lots:
```bash
PACKER=$(idtok packer@millstory.in "$PACKER_PW")
api POST   "$PACKER" /sublots '{"jobId":"0..0","drumCount":2,"quality":"normal"}'  # expect 403
api POST   "$SIEVER" /sublots '{"jobId":"0..0","drumCount":0,"quality":"normal"}'  # expect 400 invalid_value
curl -s -o /dev/null -w '%{http_code}' "$BASE/sublots?jobId=x"                     # expect 401 (no token)
```
Reopen scoping: `GET /tasks/reopenable` returns only the caller's completed tasks with
no started dependent. Read-only state snapshot — copy into `backend/` first (ESM resolves
bare imports from the file's dir):
`cp scripts/inspect-state.mjs backend/ && (cd backend && node inspect-state.mjs); rm backend/inspect-state.mjs`.

## 6. Destructive actions — DO NOT execute live
**Purge test data** and **Close held job** mass-delete/mutate live MongoDB. The sandbox
blocks them and so should you: drive only to the confirmation gate, screenshot it, and
**Cancel** (the `admin` command already does this). Report them as "affordance + gate
verified; execution left to the owner." Same for `go-live` (one-way). Never reset
passwords or enable project APIs to get around auth — ask the owner instead.

## 7. Cleanup & reporting
- Remove `/tmp/mflow-creds.json` (plaintext passwords).
- Test jobs you created persist (`isTest=true`); tell the owner they're clearable via
  `/admin` → Purge, and name any job left in `qc_hold`.
- Note that the dev servers are still running (or stop them).
- Report per the `verify` skill format: verdict + per-step observations + screenshots,
  and explicitly state which destructive paths you did NOT execute and why.
