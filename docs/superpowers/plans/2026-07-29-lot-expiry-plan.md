# Lot Expiry — build plan

**Branch:** `feat/lot-expiry` · Spec: `../specs/2026-07-29-lot-expiry.md`

Execute top-to-bottom. Each task is independently committable. TDD where a `[test]` tag
appears. Gate = backend `tsc --noEmit` + targeted tests; frontend `npm run build`.

## Phase A — config fields
- [ ] A1. `RawMaterial.shelfLifeDays?: Number` on the schema.
- [ ] A2. Allowlist it in POST `/raw-materials` (routes/rawMaterials.ts ~L75) and the
      numeric loop in PATCH `/:id` (~L173).
- [ ] A3. `ProductConfig.shelfLifeDays?: Number` on the schema + its save route allowlist.
- [ ] A4. `Organization.settings.expiryWarnDays: Number` default 14 + System Admin route allowlist.
- [ ] A5. Frontend inputs: raw-material edit form, product-config form, System Admin page.

## Phase B — compute + store expiry
- [ ] B1. `GrainLot.expiresAt?: Date` on the schema.
- [ ] B2. `InwardingInput.expiresAt?: Date`; in `recordInwarding` set
      `expiresAt = input.expiresAt ?? (material.shelfLifeDays ? addDays(receivedAt, shelfLifeDays) : undefined)`.
- [ ] B3. Parse `expiresAt` in POST `/inwarding`; leave PO-receive path computed-only
      (no printed date at bulk receive) unless a per-line date is wanted.
- [ ] B4. [test] expiry compute: manual-wins / shelf-life fallback / null.
- [ ] B5. `SubLot.expiresAt?: Date` on the schema.
- [ ] B6. At sub-lot creation, look up `ProductConfig.shelfLifeDays` for the variety and
      set `expiresAt = addDays(now, shelfLifeDays)` (createdAt == now at insert).

## Phase C — hard block (exclude expired everywhere)
- [ ] C1. Shared helper `notExpiredMatch(now)` (services/expiry.ts):
      `{ $or: [{ expiresAt: { $exists: false } }, { expiresAt: null }, { expiresAt: { $gt: now } }] }`.
- [ ] C2. `drawAdditiveFefo` (rawConsumption.ts:249) — add notExpired to `find`.
- [ ] C3. `consumeInHouseMilling`/`consumeDeclaredForRun` — pull `expiresAt` into `.select`,
      treat expired declared lots as invalid → skip + `stock_discrepancy` flag "expired".
- [ ] C4. `drawIntermediateFefo` (intermediateConsumption.ts:39) — exclude expired +
      sort `{ expiresAt: 1, createdAt: 1, _id: 1 }`.
- [ ] C5. `availability.ts` flour pool — exclude expired SubLots (find where the pool reads
      SubLots) so the fill/pack hard gate 409s on expired stock.
- [ ] C6. Declaration 409: reject an expired lot with `lot_expired` at the point declaredLots
      are first accepted (task completion validation). Map to a 409 in the route.
- [ ] C7. [test] FEFO-by-expiry order; expired excluded from both draws; gate 409 on
      expired-only flour; declared expired grain skipped+flagged.

## Phase D — surface it
- [ ] D1. `expiresAt` in frontend `GrainLot` type (rawmaterials/api.ts); render on the lot row.
- [ ] D2. Thread `expiryWarnDays` (org setting) to the page; red = past, amber = within window.
- [ ] D3. Also render vendorName, receivedAt (inwarded), inspectedAt, inspectedByName on the
      lot row — the original `/raw-materials` gap; data already ships. Optional:
      `receivedByName` at inwarding (or uid→name resolve) for the inwarder identity.
- [ ] D4. Same expiry display on the intermediate-goods stock page (SubLot).

## Phase E — gate + integrate
- [ ] E1. backend `npx tsc --noEmit` + all new `test-*.ts` green.
- [ ] E2. frontend `npm run build`.
- [ ] E3. Optional: verifier-ui smoke (inward a lot with shelf-life → expiry shows; expired
      lot blocked at fill).
- [ ] E4. Rebase onto origin/main; merge + deploy from primary `~/code/mflow`; then
      `git worktree remove ~/code/mflow-lot-expiry` + `git branch -d feat/lot-expiry`.

## Notes / footguns
- Additives = `RawMaterial.category:'additive'`, same `GrainLot` model as grain — one path.
- SubLot FEFO today is FIFO-by-createdAt; C4 makes it real FEFO.
- No backfill: existing lots have null expiresAt → "—" and remain drawable.
- `isTest` default footgun doesn't apply here (no new job creation).
