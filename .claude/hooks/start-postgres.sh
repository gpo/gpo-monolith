#!/bin/bash
# Cloud environments run the image's Postgres 16 instead of Docker (Docker Hub rate-limits pulls); processes don't survive into sessions, so start it here.
[ "$CLAUDE_CODE_REMOTE" = "true" ] || exit 0
command -v pg_ctlcluster >/dev/null || exit 0
pg_ctlcluster 16 main start 2>/dev/null || true
exit 0
