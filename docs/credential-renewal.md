# Credential Renewal Guide

When the monitor reports `AUTH_EXPIRED`, refresh the upstream token and update both **Cloudflare Workers** and **GitHub Actions** secrets.

## 1. Validate a Fresh Token Locally

If you captured an updated upstream request locally into a JSONL file (outside this repository), run:

```sh
python3 scripts/renew_credentials.py \
  --capture /absolute/path/to/capture.jsonl \
  --repo "<OWNER/REPO>" \
  --account-id "<YOUR_CLOUDFLARE_ACCOUNT_ID>" \
  --sync-github
```

Or validate an existing local file under `qft-private/login.json` without modifying secrets:

```sh
python3 scripts/renew_credentials.py --check-only
```

Notes:
- `scripts/renew_credentials.py` tests the token against the live endpoint before touching `qft-private/login.json` (stored with `0600` permissions and ignored by git).
- Passing `--sync-github` writes `QFT_TOKEN` (and `QFT_COMPANY_URL` when non-empty) to GitHub Actions Secrets via `gh secret set` using stdin so values never appear in command-line arguments.

## 2. Update Cloudflare Worker Secrets

Update the Worker secrets using Wrangler without leaving credentials in shell history:

```sh
printf '%s' "$QFT_TOKEN" | npx wrangler secret put QFT_TOKEN
# Only if your deployment uses a non-empty company routing header:
printf '%s' "$QFT_COMPANY_URL" | npx wrangler secret put QFT_COMPANY_URL
```

Alternatively, use the Cloudflare API `PUT /accounts/{account_id}/workers/scripts/{script_name}/secrets` with the generated local plan in `qft-private/credential-sync-plan.local.json`.

## 3. Post-Renewal Verification

1. Trigger a silent Worker check (`notify: false` does not push or overwrite `latest`):

```sh
curl -fsS -X POST "https://<your-worker-subdomain>.workers.dev/run" \
  -H "Authorization: Bearer $MONITOR_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"notify":false}'
```

2. Run the GitHub Actions `Daily QFT electricity backup` workflow manually with `mode = dry-run`.
3. Confirm both platforms return `query_ok: true` and consistent balance readings.

> Security reminder: Do not commit `qft-private/`, `status/`, or any `.local.json` file to a public repository.
