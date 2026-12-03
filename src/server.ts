import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  appendStructuredSheetRowSchema,
  runAppendStructuredSheetRow,
} from "./tools/append-sheet-row.js";
import {
  fetchExternalApiMetricsSchema,
  runFetchExternalApiMetrics,
} from "./tools/fetch-metrics.js";
import { runSendOpsAlert, sendOpsAlertSchema } from "./tools/send-ops-alert.js";

export const SERVER_NAME = "mcp-ops-toolkit";
export const SERVER_VERSION = "1.0.0";

function toToolResult(payload: { ok: boolean } & Record<string, unknown>) {
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(payload, null, 2),
      },
    ],
    isError: !payload.ok,
  };
}

export function createOpsMcpServer(): McpServer {
  const server = new McpServer(
    {
      name: SERVER_NAME,
      version: SERVER_VERSION,
    },
    {
      capabilities: {
        tools: {},
      },
    },
  );

  server.registerTool(
    "fetch_external_api_metrics",
    {
      title: "Fetch External API Metrics (REST / GraphQL)",
      description:
        "Typed REST/GraphQL client with timeout, exponential-backoff retries, SSRF protection, and env-var auth indirection for financial, SaaS, and advertising metrics.",
      inputSchema: fetchExternalApiMetricsSchema.shape,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (args) => {
      const parsed = fetchExternalApiMetricsSchema.parse(args);
      const result = await runFetchExternalApiMetrics(parsed);
      return toToolResult(result);
    },
  );

  server.registerTool(
    "append_structured_sheet_row",
    {
      title: "Append Structured Sheet Row (Google Sheets / Webhook)",
      description:
        "Validates structured JSON from call transcripts, financial reports, or ops pipelines and appends a deterministic row to Google Sheets API v4 or a downstream webhook (n8n / Make / REST).",
      inputSchema: appendStructuredSheetRowSchema.shape,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (args) => {
      const parsed = appendStructuredSheetRowSchema.parse(args);
      const result = await runAppendStructuredSheetRow(parsed);
      return toToolResult(result);
    },
  );

  server.registerTool(
    "send_ops_alert",
    {
      title: "Send Structured Ops Alert (Slack)",
      description:
        "Dispatches structured Slack Block Kit operational alerts with severity badges, KPI fields, runbook links, and exponential-backoff retry.",
      inputSchema: sendOpsAlertSchema.shape,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (args) => {
      const parsed = sendOpsAlertSchema.parse(args);
      const result = await runSendOpsAlert(parsed);
      return toToolResult(result);
    },
  );

  return server;
}
