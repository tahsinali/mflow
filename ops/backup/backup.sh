#!/usr/bin/env bash
# Dumps the production database to GCS. Runs as a Cloud Run Job, fired daily by Cloud Scheduler.
#
# Atlas free-tier clusters have NO automated backups (MongoDB's own docs: "Atlas backups are not
# available for Free clusters... use mongodump"). This is that mongodump.
#
# Env:
#   MONGO_URI       required, from Secret Manager. Includes the database name.
#   BACKUP_BUCKET   required, bucket name without the gs:// prefix.
#   MIN_BYTES       optional, floor for the sanity check (default 10240). A dump that comes back
#                   near-empty is the classic silent backup failure — fail loudly instead.
set -euo pipefail

: "${MONGO_URI:?MONGO_URI is required}"
: "${BACKUP_BUCKET:?BACKUP_BUCKET is required}"
MIN_BYTES="${MIN_BYTES:-10240}"

STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
DAY="$(date -u +%Y-%m-%d)"
DOM="$(date -u +%d)"
LOCAL="/tmp/mflow-${STAMP}.archive.gz"
LOG="/tmp/mflow-${STAMP}.manifest.txt"
DEST="gs://${BACKUP_BUCKET}/daily/mflow-${STAMP}.archive.gz"

echo "[backup] start ${STAMP}"

# The manifest is mongodump's own stderr, and it is BOTH echoed to Cloud Logging and uploaded to the
# bucket — so it must never be trusted to be credential-free. A successful dump logs only collection
# names and counts, but a CONNECTION FAILURE can put the server address (and in some tool versions a
# full URI) into that same stream. Scrub the file in place the moment it is written, before anything
# reads it, so neither the success path nor the failure path can carry a credential outward.
redact() {
  sed -i -E \
    -e 's#mongodb(\+srv)?://[^[:space:]"]*#<redacted-uri>#g' \
    -e 's#[A-Za-z0-9._%+-]+:[^@[:space:]/]+@#<redacted-credential>@#g' \
    "$1"
}

# Dump to disk FIRST, then verify, then upload. Streaming mongodump straight into the bucket would
# publish a truncated archive if the dump died mid-stream — this way a bad dump never reaches GCS.
# secondaryPreferred keeps the read off the primary the app is using.
# stderr is kept: it carries a per-collection document count, which becomes the manifest a restore
# test compares against. Without it, verifying a restore means querying production for counts —
# so each archive ships with its own expected answer instead.
mongodump \
  --uri="${MONGO_URI}" \
  --readPreference=secondaryPreferred \
  --archive="${LOCAL}" \
  --gzip 2>"${LOG}" || { redact "${LOG}"; cat "${LOG}" >&2; exit 1; }
redact "${LOG}"
cat "${LOG}" >&2

SIZE="$(stat -c %s "${LOCAL}")"
echo "[backup] archive ${SIZE} bytes"
if [ "${SIZE}" -lt "${MIN_BYTES}" ]; then
  echo "[backup] FAILED: archive is ${SIZE} bytes, under the ${MIN_BYTES} floor — not uploading" >&2
  exit 1
fi

gcloud storage cp "${LOCAL}" "${DEST}"
# The manifest rides alongside the archive so a restore test has the expected counts to hand.
gcloud storage cp "${LOG}" "${DEST%.archive.gz}.manifest.txt"
echo "[backup] uploaded ${DEST}"

# Monthly copy on the 1st, into a prefix the lifecycle rule keeps for two years. Traceability
# records have to outlive shelf life, so a 90-day-only tail is not enough on its own.
if [ "${DOM}" = "01" ]; then
  gcloud storage cp "${DEST}" "gs://${BACKUP_BUCKET}/monthly/mflow-${DAY}.archive.gz"
  echo "[backup] monthly copy written"
fi

rm -f "${LOCAL}" "${LOG}"
echo "[backup] done"
