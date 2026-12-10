#!/usr/bin/env bash
# Install under ~/dossier; run from the unprivileged user's crontab.
set -euo pipefail
umask 077
cd "$HOME/dossier"
docker compose -f docker-compose.yml -f deploys.compose.yml run --rm -T --no-deps deploys
