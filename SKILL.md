---
name: mcp-ops-toolkit
description: Connect Claude Code, Cursor, or Antigravity agents to external REST/GraphQL financial & ads APIs, structured Google Sheets / Webhook sinks, and Slack operational alerts via the mcp-ops-toolkit MCP server.
---

# Agent Skill: `mcp-ops-toolkit`

Use this skill when an AI agent needs to pull live metrics from external REST/GraphQL APIs, persist validated JSON from call transcripts or reports into Google Sheets / n8n webhooks, or send structured operational alerts to Slack.

## Prerequisites

1. Build the server once: `npm install && npm run build`.
2. Configure required environment variables in your MCP client config or container runtime (see `.env.example`). **Never pass raw secrets or API tokens in tool arguments**—always reference them by environment variable name (`authEnvVar`, `webhookEnvVar`).

## Available MCP Tools

### 1. `fetch_external_api_metrics`
- **When to use:** Pulling financial KPIs, margin snapshots, SaaS billing stats, or ads performance from external REST or GraphQL APIs.
- **Safety pattern:**
  1. Pass `authEnvVar` (e.g., `"METRICS_API_TOKEN"`) instead of raw `Authorization` headers.
  2. Always set `extractPath` (e.g., `"data.summary"`) on large responses to preserve context window tokens.
  3. Use `dryRun: true` first when verifying a new endpoint URL, query parameters, or GraphQL document.
- **Resilience built in:** Automatic timeout via `AbortController`, exponential backoff with jitter on HTTP `408`/`429`/`5xx`, `Retry-After` handling, and SSRF blocking on private/metadata IPs.

### 2. `append_structured_sheet_row`
- **When to use:** Persisting structured output from call transcriptions (e.g., discovery calls, action items), P&L/margin audits, or campaign syncs into Google Sheets (`destination: "google_sheets"`) or an `n8n` / REST webhook (`destination: "webhook"`).
- **Deterministic 7-column schema:**
  `[timestamp, record_type, source, summary, metrics_json, tags, metadata_json]`
- **Safety pattern:**
  1. Call with `dryRun: true` first if writing to a production financial spreadsheet for the first time.
  2. Supply an `idempotencyKey` (e.g., `"call-<id>"` or `"daily-pnl-2026-11-30"`) when targeting downstream webhooks to prevent duplicate rows on retries.

### 3. `send_ops_alert`
- **When to use:** Escalating anomalies, margin drift, failed syncs, or deployment completions to Slack.
- **Safety pattern:**
  1. Choose accurate `severity` (`info`, `success`, `warning`, `critical`).
  2. Include compact `metrics` (key-value scalars), `service`, `environment`, and `dedupeKey` for clean incident triage.
  3. Use `dryRun: true` to inspect the Slack Block Kit JSON before broadcasting to a production channel.

## Recommended End-to-End Agent Workflow

1. **Extract:** Call `fetch_external_api_metrics` with `extractPath` to retrieve current revenue, spend, or margin KPIs.
2. **Analyze & Structure:** Compute deltas, anomalies, or executive bullet summaries in-context.
3. **Persist:** Call `append_structured_sheet_row` with validated `metrics` and `summary` to log the structured record.
4. **Escalate (conditional):** If a threshold is breached (e.g., margin drop or API failure), call `send_ops_alert` with `severity: "warning"` or `"critical"` and an `actionUrl` to the dashboard/runbook.
