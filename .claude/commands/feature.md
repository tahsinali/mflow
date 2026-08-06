---
description: Set up an isolated git worktree for a new parallel feature and print the exact launch path
argument-hint: <feature-name>
allowed-tools: Bash(git worktree add:*), Bash(git fetch:*), Bash(git worktree list:*), Bash(git branch:*), Bash(ls:*), Bash(test:*), Bash(cp:*)
---

The user wants to start a new feature named `$1` in an **isolated worktree**, so a parallel Claude session can work on it without sharing files with the primary checkout at `~/code/mflow`.

Do exactly this, in order. Stop and report if any step fails.

1. Reject a missing or unsafe name. `$1` must be non-empty and match `^[a-z0-9][a-z0-9-]*$` (lowercase, digits, hyphens). If not, tell the user the naming rule and stop.

2. `git fetch origin --quiet` so the branch is based on the latest `main`.

3. Refuse to clobber. If the branch `feat/$1` already exists, or the directory `~/code/mflow-$1` already exists, or a worktree is already registered there, STOP and report which — do not overwrite. Suggest the user pick a different name or remove the existing one.

4. Create the worktree from current origin/main:
   `git worktree add ~/code/mflow-$1 -b feat/$1 origin/main`

5. Seed the gitignored local env into the new worktree. `git worktree add` only materializes tracked files, so `backend/.env` and `frontend/.env` are absent in a fresh worktree — without them the backend won't connect and a frontend deploy ships a blank bundle (`auth/invalid-api-key`). Copy them from the primary checkout:
   `cp ~/code/mflow/backend/.env ~/code/mflow-$1/backend/.env`
   `cp ~/code/mflow/frontend/.env ~/code/mflow-$1/frontend/.env`
   If a source file is missing, warn about that specific file but continue — the worktree is still valid, just not runnable/deployable until it's supplied.

6. Confirm with `git worktree list`, then print a short handoff block the user can copy:
   - The worktree path: `~/code/mflow-$1`
   - The branch: `feat/$1`
   - Note that `backend/.env` and `frontend/.env` were seeded from the primary checkout (or flag which were missing).
   - **Launch instruction:** "Start a NEW Claude Code session with its working directory set to `~/code/mflow-$1` (open a terminal there and run `claude`, or point the app's folder at it). Do NOT work on this feature from the primary `~/code/mflow` checkout."
   - A reminder that when the feature is done, it integrates through `main` from the primary checkout (merge + deploy there), then `git worktree remove ~/code/mflow-$1` and `git branch -d feat/$1`.

Do not start implementing the feature yourself in this session — this command only provisions the isolated workspace. The feature work happens in the new session launched in the worktree.
