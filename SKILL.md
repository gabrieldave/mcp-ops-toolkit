---
name: mcp-ops-toolkit
description: Connect Claude Code, Cursor, or Antigravity agents to weekly finance sheets, external REST/GraphQL APIs, structured Google Sheets / Webhook sinks, and Slack operational alerts via the mcp-ops-toolkit MCP server.
---

# Agent Skill: `mcp-ops-toolkit`

Use this skill when an AI agent needs to inspect weekly gross margins, pull metrics from external REST/GraphQL APIs, persist validated JSON from call transcripts or reports, or send operational alerts to Slack.

## Prerequisites

1. Build the server once: `npm install && npm run build`.
2. Configure environment variables in the MCP client or container runtime (see `.env.example`).
3. Never pass raw secrets or API tokens in tool arguments. Reference secrets by environment variable name.

## Available MCP Tools

### 1. `get_weekly_margin`

- **When to use:** Reviewing weekly gross margin by account from a Google Sheets finance range.
- **Input:** `week` in ISO format (for example `2026-W48`), and `thresholdPct` as a percentage (25 means 25%).
- **Default range:** `Margenes_demo!A1:D8`.
- **Calculation:** `grossProfit = revenue - cost`; `grossMargin = grossProfit / revenue`.
- **States:** `Cumple`, `Bajo la meta`, `Sin ventas`, `Falta costo`, or `Datos inválidos`.
- **Safety:** Zero revenue is not reported as a 0% margin. A missing cost is not converted to zero. The demo spreadsheet contains fictional figures and must be labeled as such.

### 2. `fetch_external_api_metrics`

- **When to use:** Pulling financial KPIs, margin snapshots, SaaS billing stats, or ads performance from external REST/GraphQL APIs.
- **Safety pattern:**
  1. Pass `authEnvVar` (e.g., `"STRIPE_API_KEY"`) instead of raw Authorization headers.
  2. Set `extractPath` on large responses to preserve context window tokens.
  3. Use `dryRun: true` first when verifying a new endpoint URL, query parameters, or GraphQL document.
- **Resilience:** Timeout via `AbortController`, exponential backoff with jitter on HTTP `408`/`429`/`5xx`, and SSRF blocking on private/metadata IPs.

### 3. `append_structured_sheet_row`

- **When to use:** Persisting structured output from call transcriptions, P&L/margin audits, or campaign syncs into Google Sheets or an `n8n` / REST webhook.
- **Deterministic 7-column schema:**
  `[timestamp, record_type, source, summary, metrics_json, tags, metadata_json]`
- **Safety pattern:**
  1. Use `dryRun: true` before writing to a production spreadsheet.
  2. Supply an `idempotencyKey` when targeting downstream webhooks.

### 4. `send_ops_alert`

- **When to use:** Escalating anomalies, margin drift, failed syncs, or deployment completions to Slack.
- **Safety pattern:**
  1. Choose accurate `severity` (`info`, `success`, `warning`, `critical`).
  2. Include compact `metrics`, `service`, and `environment`.
  3. Use `dryRun: true` to inspect the Slack Block Kit payload.
  4. For a durable one-time report, pass `idempotencyScope` with `channel`, ISO `week`, and `reportType`. The scope is reserved in PostgreSQL before Slack is called.
  5. If delivery is `uncertain`, inspect Slack before any manual retry. Do not clear the PostgreSQL row until the outcome is known.

## Recommended Weekly Finance Workflow

1. Call `get_weekly_margin` for the requested ISO week and target percentage.
2. Review all returned states. Do not interpret `Sin ventas` or `Falta costo` as a calculated margin.
3. Summarize only accounts below the target.
4. Call `send_ops_alert` with a warning severity, the account and margin metrics, and an `idempotencyScope` such as:
   `{ channel: "ops-demo", week: "2026-W48", reportType: "weekly-margin" }`.
5. If the alert already exists, report its stored state instead of sending it again.
6. Preserve the source range and the MCP tool-call trace for audit evidence.

## Recommended General Agent Workflow

1. **Extract:** Call `fetch_external_api_metrics` with `extractPath` to retrieve current revenue, spend, or margin KPIs.
2. **Analyze & Structure:** Compute deltas, anomalies, or executive bullet summaries.
3. **Persist:** Call `append_structured_sheet_row` with validated metrics and metadata.
4. **Escalate:** If a threshold is breached, call `send_ops_alert` with the correct severity and, where duplicate delivery is unacceptable, a durable `idempotencyScope`.
