# mcp-ops-toolkit

> **Production-ready Node.js + TypeScript MCP server (stdio + Streamable HTTP/SSE)**  
> Connect Claude Code, Cursor, and custom AI agents to external REST/GraphQL metrics APIs, Google Sheets, PostgreSQL-backed alert idempotency, and Slack operational notifications.

[![Node.js >= 20](https://img.shields.io/badge/Node.js-%3E%3D20-339933?style=flat-square&logo=nodedotjs&logoColor=white)](https://nodejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.8-3178C6?style=flat-square&logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![MCP SDK](https://img.shields.io/badge/MCP_SDK-1.x-111827?style=flat-square)](https://modelcontextprotocol.io/)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue?style=flat-square)](LICENSE)

---

## Architecture

```mermaid
flowchart LR
    Agent["AI Agent<br/>(Claude Code / Cursor / Custom)"]
    Agent -->|"stdio or Streamable HTTP /mcp"| Server["mcp-ops-toolkit<br/>(Node.js + TypeScript + Zod)"]

    Server --> M["get_weekly_margin<br/>Google Sheets API v4"]
    Server --> T1["fetch_external_api_metrics<br/>REST / GraphQL"]
    Server --> T2["append_structured_sheet_row<br/>Google Sheets / Webhook"]
    Server --> T3["send_ops_alert<br/>Slack Block Kit"]

    M --> Sheets["Finance Sheet"]
    T1 --> APIs["Financial / Ads / SaaS APIs"]
    T2 --> Sheets
    T3 --> PG["PostgreSQL<br/>via private PostgREST"]
    PG --> Slack["Slack Ops Channel"]
    T3 --> Slack
```

### Production fundamentals

- **Zero-Secret Context Hygiene:** Agents pass environment variable names (`authEnvVar`, `webhookEnvVar`), never raw API keys.
- **Resilient HTTP Engine:** Native `fetch` with `AbortController` timeouts, exponential backoff + jitter, and `Retry-After` handling on `408`/`429`/`5xx`.
- **SSRF Protection by Default:** Plain HTTP and private/cloud-metadata IP ranges are blocked unless explicitly allowed. The PostgREST integration opts into private-network access only for its operator-configured internal URL. Keep `ALLOW_PRIVATE_NETWORKS=false` in production for agent-supplied API requests.
- **Google Sheets Auth:** Native `node:crypto` RS256 Service Account JWT signing, without a Google SDK dependency.
- **Durable Slack Idempotency:** Optional PostgreSQL reservation by channel + ISO week + report type. When this mode is enabled, an ambiguous Slack POST is never retried automatically.
- **Dual Transport + Container Ready:** Local `stdio` or remote Streamable HTTP (`/mcp`) + legacy SSE (`/sse`), with `GET /api/health` and optional constant-time Bearer token auth.

---

## Quick Start

### 1. Install, build, and test

```bash
git clone https://github.com/gabrieldave/mcp-ops-toolkit.git
cd mcp-ops-toolkit
cp .env.example .env
npm install
npm run build
npm run typecheck
npm test
```

### 2. Run in stdio mode

```bash
npm start
```

### 3. Run in HTTP mode

```bash
MCP_TRANSPORT=http PORT=3000 npm start
curl http://localhost:3000/api/health
```

### 4. Run with Docker

```bash
docker build -t mcp-ops-toolkit .
docker run --rm -p 3000:3000 --env-file .env mcp-ops-toolkit
```

---

## Weekly Margin Demo — Eightx / BairesDev

This scenario recreates a finance operations request: an analyst asks an AI agent to identify accounts below a 25% gross-margin target and publish the exception to Slack.

The Google Sheets API connection is real. The sample MXN figures are fictional and must be presented as demo data.

### Scenario data

Import the `Margenes_demo` tab from the portfolio workbook into Google Sheets. Keep the tab name and the range `Margenes_demo!A1:D8`. Share the spreadsheet with the Google service account as Viewer.

For the ISO week `2026-W48`, the expected results are:

| Account | Revenue | Cost | Gross margin | Status |
|---|---:|---:|---:|---|
| Norte | $120,000 | $84,000 | 30% | Cumple |
| Centro | $100,000 | $78,000 | 22% | Bajo la meta |
| Este | $60,000 | $45,000 | 25% | Cumple |
| Sur | $0 | $0 | — | Sin ventas |
| Oeste | $40,000 | Missing | — | Falta costo |

A margin exactly at 25% meets a 25% target. Zero sales and a missing cost are separate states and must not be treated as a 0% margin.

### Configure Google Sheets

Set `GOOGLE_SHEETS_DEFAULT_ID` to the spreadsheet ID and configure one of:

- `GOOGLE_SERVICE_ACCOUNT_JSON`
- `GOOGLE_SERVICE_ACCOUNT_EMAIL` plus `GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY`
- `GOOGLE_SHEETS_ACCESS_TOKEN` for a short-lived token

The agent calls:

```json
{
  "week": "2026-W48",
  "thresholdPct": 25
}
```

Tool: `get_weekly_margin`

The tool reads `Margenes_demo!A1:D8`, calculates gross profit and gross margin, and returns each account with its status and source range.

### Configure PostgreSQL-backed Slack idempotency

The `send_ops_alert` tool already sends Slack Block Kit messages. For this demo, pass `idempotencyScope` so the server reserves a unique row before sending.

1. Run [database/001_ops_alert_deliveries.sql](./database/001_ops_alert_deliveries.sql) against the PostgreSQL database.
2. Set a strong password on the `authenticator` database role created by the migration.
3. Deploy PostgREST on the same private Coolify network as the MCP container. Do not publish the PostgREST port publicly.
4. Configure PostgREST with:
   - `PGRST_DB_URI=postgres://authenticator:<DB_PASSWORD>@<internal-db-host>:5432/<database>`
   - `PGRST_DB_SCHEMAS=public`
   - `PGRST_DB_ANON_ROLE=ops_alert_service`
   - `PGRST_JWT_SECRET=<32+ character secret>`
   - `PGRST_SERVER_PORT=3000`
5. Set `OPS_ALERTS_REST_URL=http://postgrest:3000/ops_alert_deliveries` in the MCP container.
6. Set `OPS_ALERTS_JWT_SECRET` to the same value as `PGRST_JWT_SECRET`.
7. Set `SLACK_WEBHOOK_URL` to a test-channel Incoming Webhook.

The agent calls `send_ops_alert` with:

```json
{
  "severity": "warning",
  "title": "Weekly gross margin below target",
  "message": "Centro closed 2026-W48 at 22% gross margin, 3 percentage points below the 25% target.",
  "service": "weekly-finance-report",
  "environment": "development",
  "metrics": {
    "account": "Centro",
    "week": "2026-W48",
    "grossMarginPct": 22,
    "targetPct": 25,
    "gapPercentagePoints": -3
  },
  "idempotencyScope": {
    "channel": "ops-demo",
    "week": "2026-W48",
    "reportType": "weekly-margin"
  }
}
```

The database enforces one row per `channel`, `week`, and `report_type`. The first call claims the row and sends the Slack POST once. Repeated calls return the stored state without sending another message.

For an ambiguous timeout or a Slack 5xx response, the delivery is marked `uncertain`. The server does not retry the POST. Inspect the Slack channel before any manual recovery. A row in `pending` also blocks duplicate sends if PostgreSQL cannot be updated after Slack accepts the message.

### End-to-end acceptance

- `GET /api/health` returns HTTP 200.
- The MCP client connects to `/mcp` with a Bearer token.
- `get_weekly_margin` returns Norte 30%, Centro 22%, Este 25%, Sur Sin ventas, and Oeste Falta costo.
- `send_ops_alert` publishes one Slack message for the defined idempotency scope.
- A repeated request after a container restart does not create a second Slack message.
- PostgreSQL contains one row for `ops-demo / 2026-W48 / weekly-margin`.
- Results are recorded in the portfolio workbook's `Pruebas` tab.

See [docs/weekly-margin-demo-script.md](./docs/weekly-margin-demo-script.md) for the recording sequence.

For the BairesDev-style client flow, see [examples/anthropic-client/README.md](./examples/anthropic-client/README.md). The Node.js client exposes the MCP tools to Claude, enforces the order margin-read then Slack-send, and blocks delivery unless the test-send flag is enabled.

---

## Connecting MCP Clients

### Cursor / Claude Desktop using stdio

```json
{
  "mcpServers": {
    "mcp-ops-toolkit": {
      "command": "node",
      "args": ["/absolute/path/to/mcp-ops-toolkit/dist/index.js"],
      "env": {
        "GOOGLE_SHEETS_DEFAULT_ID": "YOUR_SPREADSHEET_ID",
        "GOOGLE_SERVICE_ACCOUNT_JSON": "YOUR_SERVICE_ACCOUNT_JSON",
        "SLACK_WEBHOOK_URL": "YOUR_SLACK_WEBHOOK_URL"
      }
    }
  }
}
```

### Remote Streamable HTTP client

```json
{
  "mcpServers": {
    "mcp-ops-toolkit-remote": {
      "url": "https://your-mcp-host.example.com/mcp",
      "headers": {
        "Authorization": "Bearer YOUR_MCP_HTTP_AUTH_TOKEN"
      }
    }
  }
}
```

Never paste real secrets into source files, Git commits, or agent prompts. Store them in the Coolify environment configuration.

---

## Tool Reference

| Tool | Purpose | Key Capabilities |
|---|---|---|
| `get_weekly_margin` | Calculate weekly gross margins from Google Sheets | ISO week filter, percentage threshold, zero-sales and missing-cost states |
| `fetch_external_api_metrics` | Pull metrics from financial, SaaS, or ads APIs | REST / GraphQL, env-var auth indirection, extraction paths, timeout + backoff, dry run |
| `append_structured_sheet_row` | Log validated JSON rows | Google Sheets API v4 or webhook, deterministic 7-column schema, idempotency header for webhook mode |
| `send_ops_alert` | Dispatch structured Slack alerts | Slack Block Kit, severity, metrics, runbook link, optional PostgreSQL-backed idempotency |

---

## Security & Verification

```bash
npm run typecheck
npm test
npm run secret-scan
```

- Built and maintained by **David Del Rio Colin** ([github.com/gabrieldave](https://github.com/gabrieldave))
- Licensed under the [MIT License](./LICENSE).
