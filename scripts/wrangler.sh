#!/usr/bin/env bash
# Run wrangler against the personal Cloudflare account, never whatever account
# this machine's own `wrangler login` points at. The API token lives in the
# system keyring, stored once with:
#   secret-tool store --label='Dead Reckoning: Cloudflare token' service dead-reckoning key cloudflare-api-token
set -euo pipefail
token="$(secret-tool lookup service dead-reckoning key cloudflare-api-token || true)"
if [ -z "$token" ]; then
  echo "No Cloudflare token in the keyring (service=dead-reckoning key=cloudflare-api-token)." >&2
  exit 1
fi
export CLOUDFLARE_API_TOKEN="$token"
export CLOUDFLARE_ACCOUNT_ID="33a06238a5449ceafbec5f2bb1db8f11"
cd "$(dirname "$0")/.."
exec npx --no-install wrangler "$@"
