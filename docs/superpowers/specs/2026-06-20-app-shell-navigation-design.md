# M1 — App Shell & Navigation — Design

**Date:** 2026-06-20
**Module:** M1 (first of the M1–M6 capability roadmap; see `BACKLOG.md` §2)
**Status:** Design approved; ready for implementation plan.
**Scope:** Frontend only. No backend changes, no new endpoints.

## Problem

MFlow has ~24 routes (`frontend/src/App.tsx:55-78`) but **no navigation shell**. The only "menu" is
the bespoke header in `frontend/src/tasks/TaskQueue.tsx:126-140` (Logo + user name + two conditional
`<a href>` links — Config, Materials — + Sign out). Every other page (`/admin`, `/admin/users`,
`/stock`, `/jobs/new`, `/sku-catalog`, `/po*`, `/materials/*`, `/company`) is reachable only by typing
the URL or via scattered in-page buttons — pages "float." The role landings `/ops`, `/quality`,
`/supervisor`, `/inventory`, `/dashboard` are empty `PlaceholderPage` stubs. Every future module
(M2–M6) adds more pages, so the float problem compounds until there's a shell.

## Goal

One role-aware shell wraps every protected page, exposing a domain-grouped, **role-filtered**
hamburger drawer; the empty role landings redirect to a useful existing page. Adding a page later
becomes a one-line registry change.

## Decisions

- **Nav pattern:** hamburger drawer for **everyone** (not role-adaptive layouts). Floor workers'
  role filter naturally yields a near-empty menu, so a single pattern serves both audiences.
- **Menu organization:** grouped **by domain** (sections), each item filtered by `user.roles[]`.
- **Empty landings:** **redirect** to the role's best existing page (option 1) — no new dashboards.
  Real per-role dashboards (Ops board, Plant dashboard, QM queue) are deferred to their own modules.

## Components

Each is small and single-purpose:

- **`frontend/src/nav/navItems.ts`** — declarative registry; the single source of truth. Each entry:
  `{ label: string, path: string, icon: LucideIcon, section: Section, roles: Role[] }`.
  Sections: `Work` | `Production` | `Inventory` | `Quality` | `Admin`. M2–M6 add one line each.
- **`frontend/src/nav/roleLanding.ts`** — `Record<Role, string>` mapping each role to its landing
  path for the empty-landing redirects; fallback `/tasks`.
- **`frontend/src/components/AppShell.tsx`** — layout wrapper: sticky top bar (`Logo`, user
  `displayName`, hamburger toggle, Sign out) + `<NavDrawer/>` + page content via React Router
  `<Outlet/>`. Absorbs the bespoke header from `TaskQueue.tsx:126-140`; the ad-hoc Config/Materials
  links there are removed once the drawer covers them.
- **`frontend/src/components/NavDrawer.tsx`** — slide-out drawer + dimmed overlay. Reads `user.roles`
  from auth context (`useAuth()`); renders only sections/items where `item.roles ∩ user.roles ≠ ∅`;
  closes on item click and on overlay tap. Uses `lucide-react` icons (already installed). Tailwind v4.

## Menu contents (domain-grouped, role-filtered)

| Section | Item → path | Roles |
|---|---|---|
| Work | My Tasks → `/tasks` | all task roles |
| Production | Jobs → `/jobs/new` · Purchase Orders → `/po` (+ `/po/monitor`, `/po/expired`) · SKU Catalog → `/sku-catalog` | ops_manager, plant_manager |
| Inventory | Flour Stock → `/stock` · Packing Materials → `/materials` (+ `/materials/config`, `/materials/po`) | inventory_manager, supervisor, plant_manager |
| Quality | *(QC pages added when they exist)* | quality_manager |
| Admin | Users & Roles → `/admin/users` · Company Profile → `/company` · Product Config → `/config` · System Admin → `/admin` | plant_manager (Product Config also quality_manager) |

Role visibility uses the existing `user.roles.includes(...)` pattern (the multi-role context already
ships `roles[]`).

## Empty-landing redirects

Replace the `PlaceholderPage` routes with `<Navigate replace>` to each role's best existing page
(sensible defaults, trivially changed later):

- `/inventory` → `/stock`
- `/quality` → `/tasks`
- `/supervisor` → `/tasks`
- `/ops` → `/po/monitor` (nearest thing to a job board today)
- `/dashboard` → `/admin`
- fallback for any role → `/tasks`

## Routing integration

Wrap the protected routes in a **layout route** rendering `<AppShell>` (it renders `<Outlet/>`), so
every page gets the shell without per-page edits. `/login` stays **outside** the shell. `RoleRouter`
(`App.tsx:35`) keeps choosing the initial landing but resolves it through `roleLanding.ts`.

## Data flow / error handling

No new data. Reads existing `useAuth()` → `user.roles`, `user.displayName`. Drawer is client-only.
Unknown/empty role → drawer shows only universally-visible items; landing falls back to `/tasks`.

## Boundaries (isolation check)

`AppShell` (layout) · `NavDrawer` (presentation) · `navItems.ts` + `roleLanding.ts` (config). Adding
a page later = one registry line; restyling the drawer never touches page code; changing redirect
targets is a config-only edit.

## Verification

Frontend-only (existing `npm test` suites are backend assertion suites — none cover FE). After
implementation:

1. `npx tsc --noEmit` in `frontend/` clean.
2. Log in as plant_manager, ops_manager, quality_manager, supervisor, inventory_manager, miller,
   packer → open the drawer → confirm only role-appropriate sections/items appear.
3. Navigate via the drawer to each destination → drawer closes, the correct page renders.
4. Hit `/ops`, `/quality`, `/supervisor`, `/inventory`, `/dashboard` directly → each redirects to
   its mapped page (no empty `PlaceholderPage`).
5. Confirm `TaskQueue` no longer shows the old bespoke Config/Materials header links (now in drawer).

## Out of scope (deferred to other modules)

- Real per-role dashboards: Ops Manager job board (`/ops`), Plant Manager dashboard (`/dashboard`),
  QM queue (`/quality`, folds into Sub-lot QC SP2).
- Any backend / endpoint work.
- New pages for M2–M6 (they register themselves in `navItems.ts` as they ship).
