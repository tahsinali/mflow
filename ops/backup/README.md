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

# Collection counts — compare against production before declaring success
docker exec mflow-restore-test mongosh verify --quiet --eval '
  db.getCollectionNames().sort().forEach(c => print(c, db[c].countDocuments()))'

docker rm -f mflow-restore-test && rm -rf "$TMP"
```

To restore *for real* into a replacement cluster, point `--uri` at the new cluster and drop the
`--nsFrom/--nsTo` rewrite.

## Verification log

Keep a line here every time a restore is actually tested. This is the record an auditor asks for.

| Date | Archive | Result |
|---|---|---|
| 2026-11-09 | `mflow-20261109T173117Z.archive.gz` (4.5 MiB) | Job + scheduler chain verified end to end; restore test pending local Docker |

## Known gaps

- **Restore is not yet automatically verified.** The job proves a dump *was written*; only the manual
  procedure above proves it can be *read back*. A weekly Cloud Run Job that stands up a throwaway
  `mongod` in-container, restores the latest archive and asserts collection counts would make this
  continuous rather than a habit. Worth doing before a certification audit.
- **No encryption beyond Google-managed keys.** Fine for now; a customer-managed key is the upgrade
  if a client contract ever demands it.
