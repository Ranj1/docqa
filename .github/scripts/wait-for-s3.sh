#!/usr/bin/env bash
# Waits until the file store (SeaweedFS) really accepts files, not just until
# its port is open: right after it starts, it can answer but still refuse
# uploads for a few seconds. Uses the API's own check (npm run check:s3),
# which creates the test bucket and uploads and removes a small file.
#
# Run it from the api folder, after `npm ci`.
set -euo pipefail

log="$(mktemp)"
for attempt in $(seq 1 30); do
  if S3_BUCKET=docqa-test npm run --silent check:s3 >"$log" 2>&1; then
    echo "The file store accepts files (attempt ${attempt})."
    exit 0
  fi
  sleep 2
done

echo "The file store still refuses files after 60 seconds. Last check:" >&2
cat "$log" >&2
exit 1
