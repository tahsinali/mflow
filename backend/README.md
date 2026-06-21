# MFlow Backend

Express 5 + TypeScript + Mongoose (MongoDB Atlas) + Firebase Admin.

## Testing

The suite runs on **Vitest** against an **ephemeral in-memory MongoDB** (`mongodb-memory-server`) — it never touches Atlas or any real database.

```bash
npm test          # vitest run — one-shot, used by preflight/CI
npm run test:watch # vitest — re-runs on save
```

How isolation works:

- `src/test/setup.ts` starts an in-memory mongod and points `MONGODB_URI` at it before any spec runs, then clears every collection after each test (`afterEach`) so tests are independent and self-cleaning.
- `connectDB()` has a **prod-safety guard** (`assertNotProdUri`): under `NODE_ENV=test` it refuses any `mongodb+srv://` URI or the Atlas host, so a misconfigured run can't reach production.
- Test files are `src/test-*.ts`. Pure-function tests need no DB; DB-integration tests just call `connectDB()` and use models — cleanup is automatic.

> Note: on macOS 13 the in-memory mongod binary is pinned to 7.0.14 via `package.json` `config.mongodbMemoryServer.version` (the default needs macOS 14+). Harmless on Linux/CI.

## Demo environment

A self-contained demo tenant lives in the **`millstory-demo`** org — fully isolated from the real `millstory-bangalore` data — so you can show the app end-to-end without entering data by hand.

```bash
npm run seed:demo   # provision/refresh the demo tenant (idempotent — purges first, then rebuilds)
npm run purge:demo  # wipe the millstory-demo tenant (org, users, jobs, challans, flags, counters)
```

**Login:** `demo@millstory.in` / `DEMO_USER_PASSWORD` (defaults to `millstory-demo`). The demo user holds all 9 roles, so a single login reaches every screen.

**What gets seeded:** a believable pipeline — one job frozen at each stage (milling, sieving, at QM batch-code release), one fully **dispatched** job with a challan + reconciled GRN, one flagged/traceable job — plus ingested POs for two fictional clients (Acme Foods, intra-state; Globex Grocers, inter-state/IGST), and **two "live" jobs** sitting at the start of the workflow so you can advance one mill→sieve→pack live during a demo.

**Important:**

- `seed:demo` writes to whatever `MONGODB_URI` (and Firebase project) your `.env` points at, scoped to `orgId: 'millstory-demo'`, and it **creates a real Firebase user** `demo@millstory.in`. Run it deliberately. It is safe to re-run — it purges the demo org first.
- Demo docs are tagged `isTest: false`, so the admin **"Purge test data"** button does **not** remove them. Use `npm run purge:demo` to clear the demo tenant.
- Demo data is fully separate from real production data (different `orgId`); purging the demo never affects `millstory-bangalore`.
