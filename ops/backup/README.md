# Database backups

MongoDB Atlas **free-tier clusters have no automated backups.** MongoDB's own documentation says
Atlas backups are unavailable on Free clusters and that you must use `mongodump`. Before 2026-11-09
there was no backup of the production database at all. This is that backup.

## What runs

| Piece | Name |
|---|---|
| Bucket (asia-south1, Mumbai — same region as the cluster) | `gs://mflow-millstory-db-backups` |
| Retention | `daily/` deleted after **90 days**; `monthly/` after **730 days** (`lifecycle.json`) |
| Connection string | Secret Manager `mflow-mongo-uri`, replicated to asia-south1 only |
| Runtime identity | `mflow-backup@mflow-millstory.iam.gserviceaccount.com` |
| Job | Cloud Run Job `mflow-backup` (asia-south1), 2 GiB, 30 min timeout |
| Trigger | Cloud Scheduler `mflow-db-backup-daily` — `0 2 * * *` Asia/Kolkata |

The service account holds exactly two grants: `secretAccessor` on that one secret, and
`objectAdmin` on that one bucket. It cannot read anything else in the project.

## How it works

`backup.sh` dumps to `/tmp` first, checks the archive is above a size floor, and only then uploads.
Streaming `mongodump` straight into the bucket would publish a truncated archive if the dump died
mid-stream; this way a bad dump never reaches GCS. The read uses `secondaryPreferred` to keep load
off the primary the app is using. On the 1st of the month the archive is also copied into
`monthly/`, which the lifecycle rule keeps for two years — traceability records have to outlive
shelf life, so a 90-day tail alone is not enough.

A dump that comes back near-empty is the classic silent backup failure, so an archive under
`MIN_BYTES` (default 10 KB) **fails the job loudly** rather than overwriting good history with
nothing.

The manifest is **scrubbed of credential-shaped content before anything reads it**. A successful
dump logs only collection names and counts, but a connection *failure* can put the server address —
and in some tool versions a full URI — into that same stream, which is then both echoed to Cloud
Logging and uploaded to the bucket. `redact()` runs on the file the moment it is written, on the
failure path as well as the success path.

Each archive ships with a `.manifest.txt` beside it — `mongodump`'s own log, which records a
per-collection document count. That is the archive's **expected answer**: a restore test compares
what it read back against the manifest, instead of having to query production for counts. The
archive carries its own proof.

## Operating it

```bash
# Run now
gcloud run jobs execute mflow-backup --region=asia-south1 --wait

# List archives
gcloud storage ls -l 'gs://mflow-millstory-db-backups/daily/**'

# Logs for the last run
gcloud run jobs executions list --job=mflow-backup --region=asia-south1 --limit=1

# Redeploy after editing backup.sh or the Dockerfile
gcloud run jobs deploy mflow-backup --source ops/backup --region=asia-south1 \
  --service-account=mflow-backup@mflow-millstory.iam.gserviceaccount.com \
  --set-env-vars=BACKUP_BUCKET=mflow-millstory-db-backups \
  --set-secrets=MONGO_URI=mflow-mongo-uri:latest \
  --memory=2Gi --task-timeout=30m --max-retries=1
```

## Restore procedure

**An untested backup is not a backup.** Restore into a throwaway local database and compare — never
into the production cluster (it is capped at 512 MB and a restore alongside live data can fill it).

```bash
TMP=$(mktemp -d)
LATEST=$(gcloud storage ls 'gs://mflow-millstory-db-backups/daily/**' | tail -1)
gcloud storage cp "$LATEST" "$TMP/dump.archive.gz"

docker run -d --name mflow-restore-test -v "$TMP:/data" mongo:8
sleep 8   # let mongod come up

# Restore the dumped `mflow` database under a different name so nothing is ambiguous
docker exec mflow-restore-test mongorestore \
  --archive=/data/dump.archive.gz --gzip \
  --nsFrom='mflow.*' --nsTo='verify.*'

# What came back
docker exec mflow-restore-test mongosh verify --quiet --eval '
  const r = db.getCollectionNames().sort().map(c => ({c, n: db[c].countDocuments()}));
  print("collections: " + r.length + "   documents: " + r.reduce((a,x)=>a+x.n,0));'

# Compare against the archive's own manifest — same collection count, same per-collection counts
gcloud storage cp "${LATEST%.archive.gz}.manifest.txt" "$TMP/manifest.txt"
grep -c "done dumping" "$TMP/manifest.txt"
grep "done dumping" "$TMP/manifest.txt" | sed -E 's/.*`mflow\.([^`]+)` \(([0-9]+) docu.*/\2 \1/' | sort -k2

docker rm -f mflow-restore-test && rm -rf "$TMP"
```

To restore *for real* into a replacement cluster, point `--uri` at the new cluster and drop the
`--nsFrom/--nsTo` rewrite.

## Verification log

Keep a line here every time a restore is actually tested. This is the record an auditor asks for.

| Date | Archive | Result |
|---|---|---|
| 2026-11-09 | `mflow-20261109T173117Z.archive.gz` (4.3 MiB) | **PASS.** Restored into a throwaway `mongo:8` container: 91 collections, 56,236 documents, 0 failed. Key collections all populated — 1,177 production jobs, 7,905 tasks, 873 challans, 290 grain lots, 729 FG lots, 42 users. Counts match the dump manifest exactly (e.g. tasks 7,905; systemflags 6,245; channelsales 4,964). Scheduler-triggered run also verified end to end. |

## Known gaps

- **The restore test is a habit, not a schedule.** The job proves a dump *was written* and the
  manifest gives it an expected answer, but something has to actually read an archive back. A weekly
  Cloud Run Job that stands up a throwaway `mongod` in-container, restores the latest archive and
  asserts the manifest counts would make this continuous. Worth doing before a certification audit —
  until then, run the procedure above by hand and add a row to the log.
- **No encryption beyond Google-managed keys.** Fine for now; a customer-managed key is the upgrade
  if a client contract ever demands it.
- **Only the `mflow` database is dumped** (the connection string names it). That is the production
  data; if another database is ever added to the cluster it will not be covered until this changes.
