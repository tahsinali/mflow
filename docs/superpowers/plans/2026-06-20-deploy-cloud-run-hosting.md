# MFlow Deploy — Cloud Run + Firebase Hosting (pilot)

**Date:** 2026-06-20
**Goal:** Put MFlow online for a real-team pilot at ~$0/mo, with no human credential re-auth in prod.

## Architecture (locked)

- **Frontend** (React/Vite) → **Firebase Hosting** (static `frontend/dist`).
- **Backend** (Express) → **Cloud Run** (container), region **`asia-south1`** (Mumbai — co-located with Atlas).
- **Auth/creds in prod:** Cloud Run runs as a **dedicated attached service account** (no SA-key JSON).
  `initializeApp({ projectId })` is already credential-less, so the metadata server supplies the SA
  token and **auto-rotates it hourly** — the local ADC-staleness problem cannot occur in prod.
- **Frontend → backend wiring:** same-origin via a **Firebase Hosting `/api/**` rewrite → the Cloud Run
  service**. No CORS, no separate API origin, no `VITE_API_URL` needed in prod (calls go to `/api/...`).
- **Secrets:** `MONGODB_URI`, `ANTHROPIC_API_KEY` in **Secret Manager**, mounted as Cloud Run env vars.
- **Cost controls (this plan):** **`--min-instances=0` (scale to zero)** + small CPU/mem, and a
  **billing budget alert** at $10/mo (email at 50/90/100%). Expected pilot cost ≈ $0–5/mo.

## Prerequisites (YOU — one-time, I can't do these)

1. `gcloud auth login` (management login — separate from the ADC we already set).
2. Upgrade `mflow-millstory` to the **Blaze** plan (attaches billing; **no base fee**). Firebase console
   → Usage and billing → Modify plan → Blaze.
3. Confirm you're **Owner/Editor** on `mflow-millstory`.
4. `gcloud config set project mflow-millstory`

Then enable APIs (I can run these once you're authed):
```bash
gcloud services enable run.googleapis.com cloudbuild.googleapis.com \
  artifactregistry.googleapis.com secretmanager.googleapis.com iam.googleapis.com \
  cloudbilling.googleapis.com billingbudgets.googleapis.com
```

## Step 1 — In-repo artifacts (safe, reversible, no cloud actions)

**`backend/Dockerfile`**
```dockerfile
FROM node:20-slim
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY . .
RUN npm run build           # tsc -> dist/
ENV NODE_ENV=production
# Cloud Run injects PORT; index.ts already reads process.env.PORT
CMD ["node", "dist/index.js"]
```

**`backend/.dockerignore`**
```
node_modules
dist
.env
.env.local
*.log
```

**`firebase.json`** (add `hosting`, keep `database`)
```json
{
  "database": { "rules": "database.rules.json" },
  "hosting": {
    "public": "frontend/dist",
    "ignore": ["firebase.json", "**/.*", "**/node_modules/**"],
    "rewrites": [
      { "source": "/api/**", "run": { "serviceId": "mflow-api", "region": "asia-south1" } },
      { "source": "**", "destination": "/index.html" }
    ]
  }
}
```

**Verify before deploy:** `index.ts` listens on `process.env.PORT` (Cloud Run sets it) — confirm; if it
hardcodes 4000, change to `process.env.PORT || 4000`. CORS: with the same-origin rewrite, prod needs no
`CORS_ORIGINS` entry, but set it to the Hosting URL anyway as defense-in-depth.

## Step 2 — Service account + roles
```bash
gcloud iam service-accounts create mflow-api --display-name="MFlow Cloud Run backend"
SA="mflow-api@mflow-millstory.iam.gserviceaccount.com"
# Firebase Admin scopes the backend uses: Auth (custom claims, user mgmt) + RTDB
gcloud projects add-iam-policy-binding mflow-millstory --member="serviceAccount:$SA" --role="roles/firebaseauth.admin"
gcloud projects add-iam-policy-binding mflow-millstory --member="serviceAccount:$SA" --role="roles/firebasedatabase.admin"
gcloud projects add-iam-policy-binding mflow-millstory --member="serviceAccount:$SA" --role="roles/secretmanager.secretAccessor"
```

## Step 3 — Secrets
```bash
printf '%s' "<MONGODB_URI>"       | gcloud secrets create MONGODB_URI       --data-file=-
printf '%s' "<ANTHROPIC_API_KEY>" | gcloud secrets create ANTHROPIC_API_KEY --data-file=-
```
(Values come from `backend/.env`. Re-run with `versions add` to rotate.)

## Step 4 — Build + deploy backend (scale to zero)
```bash
gcloud run deploy mflow-api \
  --source backend \
  --region asia-south1 \
  --service-account "$SA" \
  --min-instances=0 --max-instances=4 \
  --cpu=1 --memory=512Mi --concurrency=80 \
  --no-allow-unauthenticated=false `# i.e. --allow-unauthenticated; the app does its own Firebase token auth` \
  --set-env-vars "NODE_ENV=production,FIREBASE_PROJECT_ID=mflow-millstory,FIREBASE_DATABASE_URL=<rtdb-url>,CORS_ORIGINS=https://mflow-millstory.web.app" \
  --set-secrets "MONGODB_URI=MONGODB_URI:latest,ANTHROPIC_API_KEY=ANTHROPIC_API_KEY:latest"
```
`--allow-unauthenticated` is correct here: Hosting calls it publicly and the **app** enforces auth via
Firebase ID tokens (`requireAuth`). `<rtdb-url>` = the `FIREBASE_DATABASE_URL` from `backend/.env`.

## Step 5 — Frontend → Hosting
```bash
cd frontend && npm run build && cd ..
firebase deploy --only hosting
```
Frontend served at `https://mflow-millstory.web.app`; `/api/**` proxies to Cloud Run via the rewrite.
(`frontend/src/api/client.ts` uses `VITE_API_URL || 'http://localhost:4000'` then appends `/api`; in
prod leave `VITE_API_URL` unset so it calls the same origin `/api`.) **Verify** the built bundle has no
`localhost:4000` baked in.

## Step 6 — MongoDB Atlas network access
Cloud Run (no VPC connector) has **dynamic egress IPs**, so IP-allowlisting isn't practical and a static
egress (VPC connector + Cloud NAT) adds ~$32/mo — **against the ~$0 goal**. For the pilot:
**Atlas → Network Access → allow `0.0.0.0/0`**, relying on the strong SCRAM credentials in `MONGODB_URI`.
(Hardening path later: VPC connector + Cloud NAT static IP, or Atlas private endpoint.)

## Step 7 — Budget alert ($10/mo, scale-to-zero safety net)
```bash
BILLING=$(gcloud billing projects describe mflow-millstory --format="value(billingAccountName)")
gcloud billing budgets create --billing-account="${BILLING##*/}" \
  --display-name="MFlow pilot budget" \
  --budget-amount=10USD \
  --threshold-rule=percent=0.5 --threshold-rule=percent=0.9 --threshold-rule=percent=1.0
```
Sends email to billing admins at 50/90/100% of $10. (Alerts only — does not cap/stop spend.)

## Step 8 — Smoke test
1. Open `https://mflow-millstory.web.app` → log in (tahsin) → lands on `/admin`.
2. A read call (e.g. `/admin/test-data-stats`) returns 200 (proves Hosting→Cloud Run→Mongo + Firebase
   token verification on the attached SA).
3. A Firebase Auth Admin path (e.g. open `/admin/users`, edit a role) succeeds — proves the SA has
   `firebaseauth.admin` (and that the local ADC limitation is gone in prod).
4. First request after idle may cold-start ~1–2s (expected with min-instances=0).

## Rollback
- Backend: `gcloud run services update-traffic mflow-api --to-revisions=<prev>=100` (instant revert).
- Frontend: `firebase hosting:rollback`.
- No data migrations in this deploy, so rollback is config-only.

## Open items to confirm at execution
- `index.ts` honors `PORT` (Step 1 verify).
- Exact `FIREBASE_DATABASE_URL` + `MONGODB_URI` pulled from `backend/.env`.
- Whether to also map a custom domain later (Hosting supports it; not needed for pilot).
