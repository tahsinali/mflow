# Working on MFlow from a Second Laptop — Dos, Don'ts & Rituals

You now edit **and deploy** MFlow from two machines. This is the guide to not
breaking prod and not losing accumulated context. Read the rituals; internalize
the don'ts.

The two hazards a second laptop introduces:
1. **Divergence** — each machine drifts (its own `main`, its own memories) unless
   you sync deliberately.
2. **Deploying the wrong tree** — `gcloud run deploy --source .` and
   `firebase deploy` ship *whatever is in the folder*, committed or not.

Every ritual below exists to defeat one of those two.

---

## The Golden Rule

> **Pull before you touch. Push before you walk away. Deploy only from a clean,
> integrated `main`.**

If you remember nothing else, remember that.

---

## Start-of-session ritual (every time, both machines)

Run this the moment you sit down — it guarantees you're not building on a stale base:

```bash
# 1. Code — get the other laptop's work
cd ~/code/mflow
git checkout main && git pull && git status   # must end CLEAN + up to date

# 2. Context — get the other laptop's memories
cd ~/mill-story
git pull                                       # pulls memory/ + vault notes
```

**Why:** the other laptop may have pushed commits *and* new memory files since you
last worked. Skipping the pull is how you end up editing an old version or losing
context the other machine already captured.

---

## End-of-session ritual (every time, both machines)

Never leave uncommitted work stranded on one laptop:

```bash
# 1. Code — push whatever you did (feature branch or main)
cd ~/code/mflow
git status                                     # review what changed
git push                                        # push your branch / main

# 2. Context — persist any new memories
cd ~/mill-story
git add memory/ && git commit -m "memory: <what changed>" && git push
```

**Why:** memories are written to *local disk* during a session. Unpushed, they're
invisible to the other laptop — and one `rm` or disk failure from gone.

---

## Shortcut commands (`wstart` / `wend`)

To avoid retyping the rituals, add this block to `~/.zshrc` (then run
`source ~/.zshrc` once):

```bash
# --- MFlow two-laptop sync -------------------------------------------------
# Start of session: pull code + memories
wstart() {
  echo "▶ pulling code…"    && (cd ~/code/mflow && git checkout main && git pull) &&
  echo "▶ pulling vault…"   && (cd ~/mill-story && git pull) &&
  echo "✅ synced — up to date"
}

# End of session: push code + memories.  Usage: wend "what I did"
wend() {
  local msg="${1:-wip}"
  echo "▶ pushing code…"    && (cd ~/code/mflow && git add -A && git commit -m "$msg" && git push)
  echo "▶ pushing memory…"  && (cd ~/mill-story && git add memory/ && git commit -m "memory: $msg" && git push)
  echo "✅ pushed"
}
# ---------------------------------------------------------------------------
```

Usage:

```bash
wstart                    # start of session — pulls both repos
wend "grn xlsx fix"       # end of session — commits + pushes both
wend                      # message defaults to "wip"
```

Baked in on purpose:
- **`wend` stages `memory/` only** in the vault (never `git add -A` there) — keeps
  the churny `.obsidian/` settings files out of your commits.
- **Each `cd` runs in a `( … )` subshell**, so your terminal stays in the directory
  you were in.

Caveat: these are happy-path wrappers. If `wend` prints `! [rejected] … fetch
first`, the other laptop pushed since your last pull — run `wstart` (or
`git pull`), resolve any conflict, then `wend` again. "nothing to commit" is
harmless.

---

## Deploy ritual (the dangerous one — follow exactly)

Deploy **only from the primary checkout `~/code/mflow` sitting on a clean `main`.**
Never from a worktree, never with uncommitted changes.

```bash
# 0. PROVE you're deploying integrated, current code
cd ~/code/mflow
git checkout main && git pull && git status    # CLEAN + up to date, or STOP

# 1. Backend → Cloud Run
cd backend
npx tsc --noEmit                               # must pass
gcloud run deploy mflow-api --source . --region asia-south1

# 2. Frontend → Firebase Hosting
cd ../frontend
npm run build                                  # tsc -b && vite build — must pass
grep -o 'AIza[A-Za-z0-9_-]*' dist/assets/index-*.js | head -1   # MUST print a key
cd ..
NODE_OPTIONS="--dns-result-order=ipv4first --no-network-family-autoselection" \
  firebase deploy --only hosting
```

Three non-obvious rules baked into that block:
- **The `grep AIza` check is not optional.** If it prints nothing, `frontend/.env`
  didn't make it into the build → you'll ship a **blank white app**
  (`auth/invalid-api-key`). Stop and fix before deploying.
- **The `NODE_OPTIONS=...ipv4first...` prefix is required** on macOS or
  `firebase deploy` dies with an undici IPv6 FetchError.
- **`--source .` uploads the whole folder.** That's why step 0 (clean `main`)
  matters — a stray uncommitted file ships to prod.

---

## Feature-work ritual (worktrees, not the primary checkout)

```bash
# Start a feature in an ISOLATED worktree — ask Claude for /feature <name>, or:
git worktree add ~/code/mflow-<name> -b feat/<name> origin/main

# Work there in a separate session (cwd = the worktree). Rebase often:
cd ~/code/mflow-<name>
git fetch && git rebase origin/main

# After merge to main, clean up:
git worktree remove ~/code/mflow-<name>
git branch -d feat/<name>
```

⚠️ **Worktree + frontend deploy = blank bundle trap.** A fresh worktree has **no
`frontend/.env`** (it's gitignored). If you ever deploy frontend from a worktree,
copy it first: `cp ~/code/mflow/frontend/.env frontend/.env`. Better: **don't
deploy from worktrees at all** — merge to `main`, deploy from the primary checkout.

---

## DOs

- ✅ **`git pull` on both `~/code/mflow` and `~/mill-story` at session start.**
- ✅ **Commit + push code AND memories at session end.**
- ✅ **Deploy only from `~/code/mflow` on a clean, pulled `main`.**
- ✅ **Run the type-check before committing:** backend `npx tsc --noEmit`;
  frontend `npm run build` (NOT `tsc --noEmit` — the build's `tsc -b` is stricter
  and catches errors `--noEmit` misses).
- ✅ **Scale your test gate to the change** — small edit → targeted tests + tsc;
  big change → fuller suite. Don't skip, don't over-run.
- ✅ **Do feature work in a worktree**, keep the primary checkout for integrate+deploy.
- ✅ **Verify the `grep AIza` bundle check** before every frontend deploy.
- ✅ **Keep `~/.claude/CLAUDE.md` in sync** between laptops if you edit your global
  operating notes (it's not in any auto-synced repo — copy it manually when changed).

## DON'Ts

- ❌ **Never commit `.env` files.** `backend/.env` (MongoDB creds, Anthropic key) and
  `frontend/.env` are gitignored for a reason. If you ever see them in
  `git status` as staged, unstage immediately.
- ❌ **Never deploy with a dirty `git status`** or from a feature branch/worktree.
- ❌ **Never edit features directly in `~/code/mflow`** — that's the deploy point;
  keep it clean. Use worktrees.
- ❌ **Never set `VITE_API_URL` to localhost** in `frontend/.env` — it bakes into the
  prod bundle and breaks prod. It's intentionally unset.
- ❌ **Never run scripts against prod DB unscoped.** Local dev is isolated to
  `mflow_dev` (via `MONGODB_DB`). The prod `mflow` DB holds live data — always scope
  scripts by `orgId`.
- ❌ **Never assume memories synced.** If you didn't `git pull` mill-story, Claude on
  this laptop is missing context the other one has.
- ❌ **Never `git push --force`** to `main` on a shared repo — you'll clobber the other
  laptop's commits.

---

## "Did I break something?" — fast diagnostics

| Symptom | Likely cause | Fix |
|---|---|---|
| App loads blank white | `frontend/.env` missing at build → no Firebase key | `grep AIza dist/...`; if empty, restore `.env`, rebuild, redeploy |
| `firebase deploy` FetchError | undici IPv6 bug | Prefix `NODE_OPTIONS="--dns-result-order=ipv4first --no-network-family-autoselection"` |
| Backend won't start locally | gcloud ADC missing | `gcloud auth application-default login` |
| `auth/invalid-api-key` in browser | same as blank-white — bad/missing frontend env | rebuild with correct `.env` |
| Claude "forgot" recent context | didn't pull mill-story memories | `cd ~/mill-story && git pull` |
| Git conflict on `memory/MEMORY.md` | both laptops wrote memory | resolve by hand (keep both machines' lines), commit |
| Deployed and something half-finished shipped | deployed from a dirty tree | redeploy from clean `main`; `git status` first next time |

---

## One-time setup on a new laptop (recap)

1. Install **Node 22**, **gcloud CLI**, **firebase-tools**.
2. `git clone` both repos: `~/code/mflow` (code) and `~/mill-story` (vault + memories).
3. Securely copy (AirDrop) the two gitignored secrets — they are NOT in git:
   - `backend/.env`
   - `frontend/.env`
4. Copy `~/.claude/CLAUDE.md` (global operating notes — not in any repo).
5. Auth, all as **tahsin@millstory.in**:
   ```bash
   gcloud auth login
   gcloud auth application-default login          # creates ADC — backend needs it
   gcloud config set project mflow-millstory
   gcloud config set run/region asia-south1
   firebase login
   ```
6. `npm install` in `backend/` and `frontend/`.
7. Verify: backend prints "MongoDB connected"; `npm run build` + `grep AIza` passes.
