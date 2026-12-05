# QFT Electricity Monitor (Public Edition)

Dual-path serverless electricity balance monitor built with **Cloudflare Workers** (primary daily cron at 08:00 CST) and **GitHub Actions** (independent stdlib-only Python fallback at 08:15 CST), delivering tiered **Pushover** alerts when balance drops below 10.00 CNY or when queries/credentials fail.

> **中文简介**：全房通电费余额双链路无服务器监控工具（公开脱敏模板版）。主链路通过 Cloudflare Workers 原生 TLS Socket 每日 08:00 查询余额并写 KV，次链路通过纯标准库 Python 在 GitHub Actions 于 08:15 独立核验补发；严格区分「登录失效 / 电表升级 / 网络异常」与真实低余额，杜绝故障误报为正常。

## Architecture

```mermaid
flowchart LR
  CF["Cloudflare Worker (08:00 CST Cron)"] -->|"Raw TLS HTTP/1.1 (cloudflare:sockets)"| QFT["Upstream Meter API"]
  CF -->|"Read / Write 90d State"| KV["Cloudflare KV (STATE)"]
  CF -->|"Normal / Priority-1 Alert"| PO["Pushover API"]
  GHA["GitHub Actions Fallback (08:15 CST)"] -->|"GET /status (HMAC Bearer)"| CF
  GHA -->|"Independent Query if Primary Missed"| QFT
  GHA -->|"Fallback / Escalation Alert"| PO
```

## Engineering Highlights

- **Raw TLS Socket Transport (`cloudflare:sockets`)**: Implements strict HTTP/1.1 response header/length/chunked-body parsing over `connect(..., { secureTransport: "on" })` with full TLS verification to bypass `fetch`-to-CDN transport issues.
- **Constant-Time HMAC Bearer Auth**: Protects `/status`, `/run`, and `/tcp-probe` with Web Crypto `HMAC-SHA256` verification against a 64-hex-character `MONITOR_API_KEY`.
- **Cent-Precision Validation & Fail-Closed Error Classification**: Parses balances to exact integer cents (`THRESHOLD_CENTS = 1000`), preserving `0.00` while explicitly separating `AUTH_EXPIRED`, `METER_UPGRADE_REQUIRED`, `AMBIGUOUS_ELECTRICITY_METERS`, and transient network retries (`QUERY_NETWORK_ERROR`) so broken credentials never masquerade as healthy balances.
- **Zero-Dependency Python Fallback & Safe Simulation Modes**: `scripts/github_monitor.py` uses Python standard library only and supports `dry-run`, `simulate-low`, `simulate-expired`, and `simulate-primary-missing` without polluting live state (`test:last` KV key / `test-latest.json`).

## Quick Start

### 1. Deploy the Cloudflare Worker

1. Copy the template config and fill in your KV namespace ID:

   ```sh
   cp wrangler.toml.example wrangler.toml
   ```

2. Create a KV namespace bound to `STATE` and set the required Worker Secrets:

| Secret | Description |
| --- | --- |
| `QFT_TOKEN` | Upstream request token |
| `QFT_COMPANY_URL` | Optional company routing header (may be empty) |
| `PUSHOVER_APP_TOKEN` | Pushover application token |
| `PUSHOVER_USER_KEY` | Pushover user or group key |
| `PUSHOVER_DEVICE` | Optional device name (default: `iphone`) |
| `MONITOR_API_KEY` | 64-char lowercase hex secret for `/status`, `/run`, `/tcp-probe` |

3. Deploy with Wrangler (`wrangler deploy`).

### 2. Enable the GitHub Actions Fallback (Private Fork Recommended)

For personal deployments, fork or mirror this repository into a **private** repository before enabling scheduled runs:

1. Add the secrets above (`QFT_TOKEN`, `QFT_COMPANY_URL`, `PUSHOVER_APP_TOKEN`, `PUSHOVER_USER_KEY`, `MONITOR_API_KEY`) to GitHub Actions Secrets.
2. Add Repository Variable `MONITOR_BASE_URL` pointing to your deployed Worker URL (and optional `PUSHOVER_DEVICE`).
3. Uncomment the `schedule` trigger in `.github/workflows/daily.yml`.

> **Security note**: Never commit real tokens, `qft-private/`, `*.local.json`, or live `status/` balance snapshots to a public repository.

## HTTP Endpoints

- `GET /health`: Public liveness check (`{ "service": "qft-electricity-monitor", "ok": true }`).
- `GET /status`: Requires `Authorization: Bearer <MONITOR_API_KEY>`; returns latest KV status.
- `POST /run`: Requires `Authorization: Bearer <MONITOR_API_KEY>`; supports `{"notify": false}`, `{"force": true}`, or `{"testCase": "low" | "expired" | "network"}`.
- `GET /tcp-probe`: Requires `Authorization: Bearer <MONITOR_API_KEY>`; verifies TLS connectivity to upstream.

## Local Testing

```sh
npm test
python3 -m unittest discover -s test -p '*_test.py'
```

See [docs/credential-renewal.md](docs/credential-renewal.md) for token rotation and verification steps.

## License

[MIT](LICENSE)
