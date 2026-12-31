#!/bin/sh
# Nightly SQLite snapshot, keeping the last 14. `.backup` takes a consistent copy even while the
# app is writing. Scheduled by the deploy user's crontab. `backup.sh predeploy` is what each deploy
# runs before new code can migrate the database; those are kept apart, the last 5.
set -eu
cd /opt/kestrel
mkdir -p backups
if [ "${1:-}" = predeploy ]; then
  name=predeploy-$(date -u +%Y-%m-%dT%H%M%S)
  keep=5
else
  name=kestrel-$(date -u +%Y-%m-%d)
  keep=14
fi
sqlite3 data/kestrel.db ".backup backups/$name.db"
gzip -f "backups/$name.db"
ls -1t backups/"${name%%-*}"-*.db.gz | tail -n +$((keep + 1)) | xargs -r rm --
