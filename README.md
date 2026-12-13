<div align="center">

# @byblackeye/mcp-ops-toolkit

**Connect AI agents to REST/GraphQL APIs, Google Sheets / webhooks, and Slack alerts through a hardened Node.js + TypeScript MCP server.**

Dual-transport Model Context Protocol server (`stdio` and Streamable HTTP/SSE) with Zod v4 validation, environment-variable credential indirection, DNS/redirect SSRF guards, and fail-closed HTTP authentication.

[![npm version](https://img.shields.io/npm/v/%40byblackeye%2Fmcp-ops-toolkit?style=flat-square&logo=npm&color=CB3837)](https://www.npmjs.com/package/@byblackeye/mcp-ops-toolkit)
[![CI](https://img.shields.io/github/actions/workflow/status/gabrieldave/mcp-ops-toolkit/ci.yml?branch=main&style=flat-square&logo=githubactions&logoColor=white&label=CI)](https://github.com/gabrieldave/mcp-ops-toolkit/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue?style=flat-square)](./LICENSE)
[![Node.js >= 20](https://img.shields.io/badge/Node.js-%3E%3D20-339933?style=flat-square&logo=nodedotjs&logoColor=white)](https://nodejs.org/)
[![TypeScript 5.8](https://img.shields.io/badge/TypeScript-5.8-3178C6?style=flat-square&logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![MCP SDK 1.x](https://img.shields.io/badge/MCP_SDK-1.x-111827?style=flat-square)](https://modelcontextprotocol.io/)

<br />

<img src="./docs/assets/portada.png" alt="mcp-ops-toolkit overview showing an AI agent calling fetch_external_api_metrics over stdio or HTTP through the hardened MCP Server to reach REST/GraphQL APIs, Google Sheets or webhooks, and Slack operational alerts" width="900" />

</div>

---

## Why `mcp-ops-toolkit`

Connecting an AI agent directly to production APIs, spreadsheets, and Slack channels introduces recurring operational risks: raw API keys leaking into prompts, unguarded outbound HTTP calls reaching private/cloud-metadata IPs, unauthenticated HTTP endpoints left open on `0.0.0.0`, and untrusted text triggering spreadsheet formulas.

`mcp-ops-toolkit` packages three production-focused MCP tools into a single TypeScript server so agents can **pull metrics**, **persist structured rows**, and **dispatch operational alerts** safely from `stdio` (OpenAI Codex CLI, OpenCode, Claude Desktop, Cursor, Antigravity) or remote Streamable HTTP/SSE (Docker, VPS).

> **Distribution & Branch Status:** Published on npm as [`@byblackeye/mcp-ops-toolkit`](https://www.npmjs.com/package/@byblackeye/mcp-ops-toolkit), distributed via [GitHub Releases](https://github.com/gabrieldave/mcp-ops-toolkit/releases), and deployable via the included [`Dockerfile`](./Dockerfile). This README documents the `main` branch. Experimental weekly-margin tooling exists separately on the `feat/weekly-margin-mcp` branch and is not part of `main`.

---

## Quick Start (Zero-Clone `npx` & First Observable Result)

### Requirements

- [Node.js](https://nodejs.org/) `>= 20.0.0` and `npm` / `npx`
- Optional: Docker (for containerized HTTP/SSE deployment)

### 1. Run directly via `npx` (no repository clone required)

```bash
npx -y @byblackeye/mcp-ops-toolkit
```

Or connect immediately from your MCP client:

#### OpenAI Codex CLI (`~/.codex/config.toml`)

```toml
[mcp_servers.mcp_ops_toolkit]
command = "npx"
args = ["-y", "@byblackeye/mcp-ops-toolkit"]
```

To supply optional credentials to the MCP server in Codex CLI, add an `[mcp_servers.mcp_ops_toolkit.env]` table with only the environment variables your tools need (e.g., `METRICS_API_TOKEN`, `OPS_SHEET_WEBHOOK_URL`, `SLACK_WEBHOOK_URL`).

#### OpenCode / Claude Desktop / Cursor / Antigravity (`mcpServers` JSON)

```json
{
  "mcpServers": {
    "mcp-ops-toolkit": {
      "command": "npx",
      "args": ["-y", "@byblackeye/mcp-ops-toolkit"],
      "env": {
        "METRICS_API_TOKEN": "replace-with-api-token",
        "OPS_SHEET_WEBHOOK_URL": "https://hooks.example.com/webhook/sheet-sink",
        "SLACK_WEBHOOK_URL": "https://hooks.slack.com/services/T00000000/B00000000/example"
      }
    }
  }
}
```

### 2. Start in HTTP mode and call your first tool

In HTTP mode, the server **fails closed** unless `MCP_HTTP_AUTH_TOKEN` is set (or `ALLOW_UNAUTHENTICATED_HTTP=true` is explicitly enabled for local development):

```bash
MCP_TRANSPORT=http HOST=127.0.0.1 PORT=3000 MCP_HTTP_AUTH_TOKEN="replace-with-local-token" npx -y @byblackeye/mcp-ops-toolkit
```

Verify the health endpoint in another terminal:

```bash
curl -sS http://127.0.0.1:3000/api/health
```

Expected response:

```json
{"status":"ok","service":"mcp-ops-toolkit","version":"1.0.0","transport":"http+sse","uptimeSec":0,"activeSseSessions":0}
```

Execute the representative `fetch_external_api_metrics` tool in `dryRun` mode against `/mcp` (no external network call or real API key required):

```bash
curl -sS -X POST http://127.0.0.1:3000/mcp \
  -H "Authorization: Bearer replace-with-local-token" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{
    "jsonrpc": "2.0",
    "id": 1,
    "method": "tools/call",
    "params": {
      "name": "fetch_external_api_metrics",
      "arguments": {
        "mode": "rest",
        "url": "https://api.example.com/v1/metrics",
        "authEnvVar": "METRICS_API_TOKEN",
        "extractPath": "data.summary",
        "dryRun": true
      }
    }
  }'
```

Expected output (Streamable HTTP SSE envelope containing the sanitized request plan):

```text
event: message
data: {"result":{"content":[{"type":"text","text":"{\n  \"ok\": true,\n  \"dryRun\": true,\n  \"requestPlan\": {\n    \"mode\": \"rest\",\n    \"method\": \"GET\",\n    \"url\": \"https://api.example.com/v1/metrics\",\n    \"authConfigured\": true,\n    \"authEnvVar\": \"METRICS_API_TOKEN\",\n    \"authHeaderName\": \"Authorization\",\n    \"extractPath\": \"data.summary\",\n    \"timeoutMs\": 10000,\n    \"maxRetries\": 3,\n    \"hasBody\": false\n  }\n}"}],"isError":false},"jsonrpc":"2.0","id":1}
```

### 3. Remote Streamable HTTP, Docker, or Build from Source

**Remote Streamable HTTP client (`/mcp`):**

```json
{
  "mcpServers": {
    "mcp-ops-toolkit-remote": {
      "url": "https://mcp.example.com/mcp",
      "headers": {
        "Authorization": "Bearer replace-with-http-auth-token"
      }
    }
  }
}
```

**Docker (multi-stage image):**

```bash
docker build -t mcp-ops-toolkit .
docker run --rm -p 3000:3000 --env-file .env mcp-ops-toolkit
```

**Build and run offline tests from source:**

```bash
git clone https://github.com/gabrieldave/mcp-ops-toolkit.git
cd mcp-ops-toolkit
cp .env.example .env
npm ci
npm run build
npm test
```

All 28 unit and offline integration tests run without real credentials or external internet calls.

> Agent usage instructions and recommended multi-tool chaining patterns live in [`SKILL.md`](./SKILL.md).

---

## Implemented Tools

### 1. Pull external metrics (`fetch_external_api_metrics`)
- Queries external HTTPS **REST** (`GET`/`POST`) and **GraphQL** (`POST`) endpoints.
- Resolves tokens indirectly from `authEnvVar` (`Bearer`, `Basic`, `ApiKey`, or `None`) while rejecting sensitive runtime environment variables and forbidden `extraHeaders` (`Host`, `Authorization`, `Cookie`, CRLF).
- Supports dot-notation response slicing (`extractPath`), `AbortController` timeouts, exponential backoff with jitter + `Retry-After` on `408`/`425`/`429`/`5xx`, and `dryRun`.

### 2. Persist structured rows (`append_structured_sheet_row`)
- Validates structured JSON records (`call_transcript`, `financial_report`, `ad_metrics`, `ops_log`, `lead_enrichment`, `custom`) into a deterministic 7-column schema: `[timestamp, record_type, source, summary, metrics_json, tags, metadata_json]`.
- Writes directly to **Google Sheets API v4** (`valueInputOption=RAW` with leading formula-character neutralization) using zero-dependency RS256 JWT signing, or forwards to a **webhook** (n8n, Make, custom REST) with `X-Idempotency-Key` and optional `X-Webhook-Secret`.

### 3. Dispatch operational alerts (`send_ops_alert`)
- Builds **Slack Block Kit** alerts with severity badges (`info`, `success`, `warning`, `critical`), structured KPI fields, runbook/dashboard links, and footer `dedupeKey`.
- Restricts destination webhooks to `hooks.slack.com` / `hooks.slack-gov.com` over HTTPS by default and supports `dryRun` payload inspection.

### MCP Tool Annotations

Every tool explicitly declares all four boolean MCP hints in [`src/server.ts`](./src/server.ts):

| Tool | `readOnlyHint` | `destructiveHint` | `idempotentHint` | `openWorldHint` |
|---|---|---|---|---|
| `fetch_external_api_metrics` | `true` | `false` | `true` | `true` |
| `append_structured_sheet_row` | `false` | `false` | `false` | `true` |
| `send_ops_alert` | `false` | `false` | `false` | `true` |

---

## Architecture & Maintenance

<div align="center">
  <img src="./docs/assets/flujo-principal.svg" alt="Editable architecture diagram tracing an MCP request through src/index.ts, src/lib/http-security.ts, src/server.ts, the three tool handlers, and outbound guards in src/lib/http.ts and src/lib/google-auth.ts" width="100%" />
</div>

### Request Trace Through the Codebase

1. **Transport & HTTP Gate:** [`src/index.ts`](./src/index.ts) selects `startStdio()` or `startHttpServer()` (`GET /api/health`, `/mcp`, `/sse`, `/messages`). HTTP requests pass through [`src/lib/http-security.ts`](./src/lib/http-security.ts) (`assertHttpAuthConfigured`, `isAllowedOrigin`, `isAuthorized`, `readJsonBody`).
2. **Tool Registry & Validation:** [`src/server.ts`](./src/server.ts) (`createOpsMcpServer`, `toToolResult`) registers the three tools with Zod v4 schemas and explicit boolean annotations, returning structured JSON with `isError`.
3. **Tool Handlers:**
   - [`src/tools/fetch-metrics.ts`](./src/tools/fetch-metrics.ts) — `fetchExternalApiMetricsSchema`, `runFetchExternalApiMetrics`
   - [`src/tools/append-sheet-row.ts`](./src/tools/append-sheet-row.ts) — `appendStructuredSheetRowSchema`, `sanitizeSpreadsheetCell`, `runAppendStructuredSheetRow`
   - [`src/tools/send-ops-alert.ts`](./src/tools/send-ops-alert.ts) — `sendOpsAlertSchema`, `buildSlackPayload`, `assertSlackWebhookUrl`, `runSendOpsAlert`
4. **Outbound Guards & Auth:**
   - [`src/lib/http.ts`](./src/lib/http.ts) — `isPrivateIp`, `assertSafeUrl`, `assertSafeUrlWithDns`, `assertSafeExtraHeaders`, `resolveEnvSecret`, `fetchWithRetry` (blocks 3xx redirects and enforces a 5 MiB response cap), `sanitizePreview`, `extractByDotPath`
   - [`src/lib/google-auth.ts`](./src/lib/google-auth.ts) — `getGoogleSheetsAccessToken`

### Where to Make Changes

| I want to change | Start at | How to verify |
|---|---|---|
| Tool registration, names, or MCP boolean hints | [`src/server.ts`](./src/server.ts) | `npm test` (`MCP Server Registration & Tool Annotations` in [`test/tools.test.ts`](./test/tools.test.ts)) |
| REST/GraphQL metrics schema, auth scheme, or `dryRun` plan | [`src/tools/fetch-metrics.ts`](./src/tools/fetch-metrics.ts) | `npm test` (`fetch_external_api_metrics` suite in [`test/tools.test.ts`](./test/tools.test.ts)) |
| 7-column row format, Sheets `RAW` sanitization, or webhook headers | [`src/tools/append-sheet-row.ts`](./src/tools/append-sheet-row.ts) | `npm test` (`append_structured_sheet_row` in [`test/tools.test.ts`](./test/tools.test.ts) & formula test in [`test/security.test.ts`](./test/security.test.ts)) |
| Slack Block Kit layout or allowed Slack webhook hosts | [`src/tools/send-ops-alert.ts`](./src/tools/send-ops-alert.ts) | `npm test` (`send_ops_alert` in [`test/tools.test.ts`](./test/tools.test.ts) & host check in [`test/security.test.ts`](./test/security.test.ts)) |
| SSRF IP/DNS rules, redirect blocking, retry policy, or secret redaction | [`src/lib/http.ts`](./src/lib/http.ts) | `npm test` (`Security Hardening Regression Suite` in [`test/security.test.ts`](./test/security.test.ts)) |
| Google Service Account RS256 JWT signing or token cache TTL | [`src/lib/google-auth.ts`](./src/lib/google-auth.ts) | `npm run typecheck && npm run build` + test with `GOOGLE_SHEETS_ACCESS_TOKEN` or service account in staging |
| HTTP Bearer auth, `Origin` rules, body size limits, or SSE session cap | [`src/lib/http-security.ts`](./src/lib/http-security.ts) and [`src/index.ts`](./src/index.ts) | `npm test` (HTTP auth/Origin tests in [`test/security.test.ts`](./test/security.test.ts)) + `curl http://127.0.0.1:3000/api/health` |

### Key Design Decisions

- **Zero external Google SDKs:** [`src/lib/google-auth.ts`](./src/lib/google-auth.ts) signs RS256 JWTs directly with Node's native `node:crypto` and caches OAuth2 tokens until 60 seconds before expiry, keeping production dependencies minimal (`@modelcontextprotocol/sdk` and `zod` only in [`package.json`](./package.json)).
- **Stateless `/mcp` transport per request:** [`src/index.ts`](./src/index.ts) instantiates a stateless `StreamableHTTPServerTransport` per `/mcp` request for container resilience while preserving `/sse` + `/messages` for legacy clients.
- **Defense-in-depth against untrusted LLM inputs:** [`src/lib/http.ts`](./src/lib/http.ts) blocks DNS-resolved private IPs, IPv4-mapped IPv6 addresses, HTTP `3xx` redirects, and internal runtime env vars; [`src/tools/append-sheet-row.ts`](./src/tools/append-sheet-row.ts) writes Google Sheets rows with `valueInputOption=RAW` and neutralizes leading formula characters.

---

## Configuration & Data Handling

Copy [`.env.example`](./.env.example) to `.env` and configure only the variables your workflow requires (all values below are fictional placeholders):

| Variable | Default | Purpose |
|---|---|---|
| `MCP_TRANSPORT` | `stdio` | Transport mode: `stdio` or `http` |
| `HOST` / `PORT` | `127.0.0.1` / `3000` | HTTP bind interface and port (`Dockerfile` sets `HOST=0.0.0.0`) |
| `MCP_HTTP_AUTH_TOKEN` | *(required in HTTP)* | Bearer token protecting `/mcp`, `/sse`, and `/messages` |
| `ALLOW_UNAUTHENTICATED_HTTP` | `false` | Set `true` only to bypass Bearer auth during local HTTP development |
| `ALLOWED_HTTP_ORIGINS` | *(localhost only)* | Comma-separated browser `Origin` allowlist for HTTP/SSE |
| `MAX_SSE_SESSIONS` | `100` | Maximum concurrent `/sse` connections |
| `ALLOW_PRIVATE_NETWORKS` | `false` | Set `true` only when calling local/private mock APIs in dev |
| `ALLOWED_OUTBOUND_HOSTS` | *(unrestricted HTTPS)* | Optional comma-separated outbound host allowlist (e.g., `api.stripe.com,.googleapis.com`) |
| `ALLOWED_AUTH_ENV_VARS` | *(denylist enforced)* | Optional comma-separated allowlist for `fetch_external_api_metrics.authEnvVar` |
| `ALLOWED_WEBHOOK_ENV_VARS` | *(denylist enforced)* | Optional comma-separated allowlist for `send_ops_alert.webhookEnvVar` |
| `ALLOW_CUSTOM_SLACK_WEBHOOK_HOSTS` | `false` | Set `true` to allow Slack-compatible webhooks outside `hooks.slack.com` |
| `METRICS_API_TOKEN` | *(unset)* | Example API credential referenced by name via `authEnvVar` |
| `OPS_SHEET_WEBHOOK_URL` / `OPS_SHEET_WEBHOOK_SECRET` | *(unset)* | Default webhook sink URL and optional `X-Webhook-Secret` header |
| `GOOGLE_SHEETS_DEFAULT_ID` | *(unset)* | Default Google Spreadsheet ID when `spreadsheetId` is omitted |
| `GOOGLE_SHEETS_ACCESS_TOKEN` or `GOOGLE_SERVICE_ACCOUNT_*` | *(unset)* | Google Sheets OAuth2 token or Service Account JSON / email + private key |
| `SLACK_WEBHOOK_URL` | *(unset)* | Default Slack Incoming Webhook URL for `send_ops_alert` |

### Data & Credential Boundaries

- **Stored locally:** Nothing is written to disk or a database. Only short-lived Google OAuth2 access tokens are cached in process memory (`src/lib/google-auth.ts`) until 60 seconds before expiry.
- **Credentials:** Read exclusively from process environment variables. Sensitive runtime variables (`MCP_HTTP_AUTH_TOKEN`, `GOOGLE_SERVICE_ACCOUNT_*`, `OPS_SHEET_WEBHOOK_SECRET`, `AWS_*`, `GH_TOKEN`, etc.) are blocked from tool-level indirection.
- **Transmitted outbound:** Tool payloads are sent only to the HTTPS endpoint requested in `fetch_external_api_metrics`, Google Sheets API v4 / configured webhook in `append_structured_sheet_row`, or the configured Slack webhook in `send_ops_alert`.

---

## FAQ

**Why does HTTP mode refuse to start without `MCP_HTTP_AUTH_TOKEN`?**  
To prevent accidental unauthenticated exposure when deploying to a VPS or container. Set `MCP_HTTP_AUTH_TOKEN`, or opt in explicitly with `ALLOW_UNAUTHENTICATED_HTTP=true` for local testing.

**Why did my request fail with an SSRF or redirect error?**  
By default, plain HTTP, private/RFC1918/CGNAT/loopback/metadata IPs (including IPv4-mapped IPv6 and DNS responses pointing to private IPs), and `3xx` redirects are blocked. For local mock servers, set `ALLOW_PRIVATE_NETWORKS=true` in development only.

**Can I inspect requests before hitting production APIs or Slack?**  
Yes. All three tools accept `dryRun: true` and return the validated request plan, 7-column row, or Slack Block Kit JSON without making external network calls.

---

## Verification & Contributing

Run the full verification suite before opening a PR or issue:

```bash
npm run typecheck     # Strict TypeScript check
npm run build         # Compile TypeScript to dist/
npm test              # 28 unit + offline integration + security regression tests
npm audit --omit=dev  # Production dependency audit (0 vulnerabilities)
npm run secret-scan   # Fails if credential patterns appear in tracked files
```

Please report bugs or feature requests via [GitHub Issues](https://github.com/gabrieldave/mcp-ops-toolkit/issues). For security vulnerabilities, follow the responsible disclosure process in [`SECURITY.md`](./SECURITY.md) (`security@byblackeye.com`) instead of opening a public issue.

---

## Credits & License

- Maintained by **BLACK EYE Software** / **David Del Rio Colin** ([github.com/gabrieldave](https://github.com/gabrieldave)).
- Released under the [MIT License](./LICENSE). See [`THIRD_PARTY_NOTICES.txt`](./THIRD_PARTY_NOTICES.txt) for runtime dependency attributions.
