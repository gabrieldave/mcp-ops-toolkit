# Anthropic SDK Client Demo

This separate Node.js client demonstrates the BairesDev-style integration: Claude receives MCP tool schemas, calls `get_weekly_margin`, reviews the result, then calls `send_ops_alert` when an account is below target.

The client deliberately blocks Slack delivery unless `ALLOW_SLACK_SEND=true`. It also blocks `send_ops_alert` until a successful margin read returns at least one below-target account.

## Install

Run these commands from this directory. The MCP client SDK is pinned to a patched v1 release. Versions earlier than 1.32.0 have a documented cross-origin redirect issue in HTTP client transports. See the [official security advisory](https://github.com/modelcontextprotocol/typescript-sdk/security/advisories/GHSA-6prh-2h8m-c8cw).

```bash
npm install @anthropic-ai/sdk @modelcontextprotocol/sdk@^1.32.0
```

## Configure

Set these variables in the client shell:

```bash
export ANTHROPIC_API_KEY="..."
export ANTHROPIC_MODEL="your-enabled-claude-model"
export MCP_SERVER_URL="https://your-mcp-domain.example.com/mcp"
export MCP_HTTP_AUTH_TOKEN="..."
export ALLOW_SLACK_SEND=false
```

Set `ALLOW_SLACK_SEND=true` only when the MCP server is connected to the test Slack webhook and PostgreSQL idempotency is configured.

## Run

```bash
node index.mjs
```

The MCP server separately needs its Google Sheets service-account variables, `SLACK_WEBHOOK_URL`, `OPS_ALERTS_REST_URL`, and `OPS_ALERTS_JWT_SECRET` in Coolify.

Expected sequence:

1. Claude calls `get_weekly_margin` for `2026-W48`.
2. The client stores the returned source and results.
3. Claude calls `send_ops_alert` only if a below-target account exists.
4. The server reserves the channel/week/report key in PostgreSQL.
5. Slack receives one warning. Repeated calls return the stored delivery state.

Do not put API keys or bearer tokens in the source file.
