import assert from "node:assert/strict";
import http from "node:http";
import { after, before, describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { assertSafeUrl, fetchWithRetry } from "../src/lib/http.js";
import { createOpsMcpServer } from "../src/server.js";
import {
  appendStructuredSheetRowSchema,
  ROW_COLUMNS,
  runAppendStructuredSheetRow,
} from "../src/tools/append-sheet-row.js";
import {
  fetchExternalApiMetricsSchema,
  runFetchExternalApiMetrics,
} from "../src/tools/fetch-metrics.js";
import {
  buildSlackPayload,
  runSendOpsAlert,
  sendOpsAlertSchema,
} from "../src/tools/send-ops-alert.js";

function parseToolTextResult(result: unknown) {
  assert.ok(result && typeof result === "object" && "content" in result, "Expected MCP tool result with content");
  const content = (result as { content?: unknown }).content;
  assert.ok(Array.isArray(content), "Expected MCP tool content array");
  const first = content[0] as { type: string; text: string } | undefined;
  assert.ok(first && first.type === "text", "Expected text content item");
  return JSON.parse(first.text) as Record<string, unknown>;
}

describe("HTTP Client & Security Guards", () => {
  it("blocks plain HTTP and private metadata IPs by default", () => {
    assert.throws(() => assertSafeUrl("http://example.com/api"), /Plain HTTP is blocked/);
    assert.throws(() => assertSafeUrl("https://169.254.169.254/latest/meta-data/"), /SSRF/);
    assert.throws(() => assertSafeUrl("https://127.0.0.1:8080/internal"), /SSRF/);
    assert.doesNotThrow(() => assertSafeUrl("https://api.stripe.com/v1/charges"));
  });
});

describe("MCP Server Registration & Tool Annotations", () => {
  it("registers all 3 tools with explicit boolean hints", async () => {
    const server = createOpsMcpServer();
    const client = new Client({ name: "mcp-ops-toolkit-test-client", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const { tools } = await client.listTools();
      const byName = new Map(tools.map((tool) => [tool.name, tool]));

      assert.deepEqual([...byName.keys()].sort(), [
        "append_structured_sheet_row",
        "fetch_external_api_metrics",
        "send_ops_alert",
      ]);

      const expectedHints = {
        fetch_external_api_metrics: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: true,
        },
        append_structured_sheet_row: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: true,
        },
        send_ops_alert: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: true,
        },
      } as const;

      for (const [toolName, expected] of Object.entries(expectedHints)) {
        const tool = byName.get(toolName);
        assert.ok(tool, `Expected tool ${toolName} to be registered`);
        assert.ok(tool.annotations, `Expected annotations on ${toolName}`);
        for (const [hint, value] of Object.entries(expected)) {
          assert.strictEqual(
            (tool.annotations as Record<string, unknown>)[hint],
            value,
            `${toolName}.${hint} should be ${String(value)}`,
          );
        }
      }
    } finally {
      await client.close();
      await server.close();
    }
  });
});

describe("MCP Tools Unit & Offline Integration Suite", () => {
  let mockServer: http.Server;
  let mcpServer: ReturnType<typeof createOpsMcpServer>;
  let mcpClient: Client;
  let baseUrl = "";
  let retryCounter = 0;
  let lastWebhookBody: Record<string, unknown> | null = null;
  let lastWebhookHeaders: http.IncomingHttpHeaders = {};
  let lastSlackBody: Record<string, unknown> | null = null;

  before(async () => {
    process.env.ALLOW_PRIVATE_NETWORKS = "true";
    process.env.TEST_METRICS_TOKEN = "unit_test_dummy_token_value";
    process.env.OPS_SHEET_WEBHOOK_SECRET = "unit_test_webhook_secret_value";

    mockServer = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      const raw = Buffer.concat(chunks).toString("utf8");
      const parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};

      if (req.url?.startsWith("/metrics-error")) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "invalid_api_key" }));
        return;
      }

      if (req.url?.startsWith("/metrics")) {
        retryCounter += 1;
        if (retryCounter === 1) {
          res.writeHead(503, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "temporary_overload" }));
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            authSeen: req.headers.authorization === "Bearer unit_test_dummy_token_value",
            data: {
              summary: { revenueUsd: 48200, grossMarginPct: 71.5, roas: 4.2 },
            },
          }),
        );
        return;
      }

      if (req.url === "/graphql-error") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ data: null, errors: [{ message: "Field 'unknownMetric' not found" }] }));
        return;
      }

      if (req.url === "/graphql") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ data: { adSpendUsd: 9500, leads: 312 } }));
        return;
      }

      if (req.url === "/sheet-webhook-error") {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "invalid_schema_payload" }));
        return;
      }

      if (req.url === "/sheet-webhook") {
        lastWebhookBody = parsed;
        lastWebhookHeaders = req.headers;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ accepted: true, rowId: "row_001" }));
        return;
      }

      if (req.url === "/slack-webhook-error") {
        res.writeHead(403, { "Content-Type": "text/plain" });
        res.end("invalid_token");
        return;
      }

      if (req.url === "/slack-webhook") {
        lastSlackBody = parsed;
        res.writeHead(200, { "Content-Type": "text/plain" });
        res.end("ok");
        return;
      }

      res.writeHead(404);
      res.end("not found");
    });

    await new Promise<void>((resolve) => {
      mockServer.listen(0, "127.0.0.1", () => {
        const addr = mockServer.address();
        if (addr && typeof addr !== "string") {
          baseUrl = `http://127.0.0.1:${addr.port}`;
        }
        resolve();
      });
    });

    process.env.TEST_SLACK_WEBHOOK = `${baseUrl}/slack-webhook`;
    process.env.TEST_SLACK_WEBHOOK_ERROR = `${baseUrl}/slack-webhook-error`;

    mcpServer = createOpsMcpServer();
    mcpClient = new Client({ name: "mcp-ops-toolkit-integration-client", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([mcpServer.connect(serverTransport), mcpClient.connect(clientTransport)]);
  });

  after(async () => {
    delete process.env.ALLOW_PRIVATE_NETWORKS;
    delete process.env.TEST_METRICS_TOKEN;
    delete process.env.OPS_SHEET_WEBHOOK_SECRET;
    delete process.env.TEST_SLACK_WEBHOOK;
    delete process.env.TEST_SLACK_WEBHOOK_ERROR;
    delete process.env.GOOGLE_SHEETS_ACCESS_TOKEN;
    delete process.env.GOOGLE_SHEETS_DEFAULT_ID;
    delete process.env.OPS_SHEET_WEBHOOK_URL;
    await mcpClient.close();
    await mcpServer.close();
    await new Promise<void>((resolve) => mockServer.close(() => resolve()));
  });

  describe("fetch_external_api_metrics", () => {
    it("retries transient 503 errors and extracts dot-path metrics with auth indirection", async () => {
      const result = await mcpClient.callTool({
        name: "fetch_external_api_metrics",
        arguments: {
          mode: "rest",
          url: `${baseUrl}/metrics`,
          authEnvVar: "TEST_METRICS_TOKEN",
          extractPath: "data.summary",
          maxRetries: 2,
          timeoutMs: 3000,
        },
      });
      assert.equal(result.isError, false);
      const payload = parseToolTextResult(result);
      assert.equal(payload.ok, true);
      assert.equal(payload.attempts, 2);
      assert.deepEqual(payload.data, { revenueUsd: 48200, grossMarginPct: 71.5, roas: 4.2 });
    });

    it("supports GraphQL queries cleanly", async () => {
      const input = fetchExternalApiMetricsSchema.parse({
        mode: "graphql",
        url: `${baseUrl}/graphql`,
        graphqlQuery: "query { adSpendUsd leads }",
        extractPath: "data",
      });
      const res = await runFetchExternalApiMetrics(input);
      assert.equal(res.ok, true);
      assert.ok("data" in res);
      assert.deepEqual(res.data, { adSpendUsd: 9500, leads: 312 });
    });

    it("returns a sanitized dryRun plan without making network calls", async () => {
      const dryMetrics = await runFetchExternalApiMetrics(
        fetchExternalApiMetricsSchema.parse({
          url: "https://api.example.com/v1/kpis",
          authEnvVar: "TEST_METRICS_TOKEN",
          dryRun: true,
        }),
      );
      assert.equal(dryMetrics.ok, true);
      assert.equal("dryRun" in dryMetrics && dryMetrics.dryRun, true);
    });

    it("returns an error when graphqlQuery is missing in graphql mode", async () => {
      const result = await mcpClient.callTool({
        name: "fetch_external_api_metrics",
        arguments: {
          mode: "graphql",
          url: `${baseUrl}/graphql`,
        },
      });
      assert.equal(result.isError, true);
      const payload = parseToolTextResult(result);
      assert.equal(payload.ok, false);
      assert.equal(payload.retryable, false);
      assert.match(String(payload.error), /graphqlQuery is required/);
    });

    it("returns an error on non-retryable upstream HTTP 401 and GraphQL errors", async () => {
      const restErr = await mcpClient.callTool({
        name: "fetch_external_api_metrics",
        arguments: {
          mode: "rest",
          url: `${baseUrl}/metrics-error`,
          maxRetries: 0,
        },
      });
      assert.equal(restErr.isError, true);
      const restPayload = parseToolTextResult(restErr);
      assert.equal(restPayload.ok, false);
      assert.equal(restPayload.status, 401);
      assert.equal(restPayload.retryable, false);

      const gqlErr = await runFetchExternalApiMetrics(
        fetchExternalApiMetricsSchema.parse({
          mode: "graphql",
          url: `${baseUrl}/graphql-error`,
          graphqlQuery: "query { unknownMetric }",
        }),
      );
      assert.equal(gqlErr.ok, false);
      assert.ok("graphqlErrors" in gqlErr && Array.isArray(gqlErr.graphqlErrors));
    });

    it("blocks private/SSRF targets when ALLOW_PRIVATE_NETWORKS is disabled", async () => {
      const previous = process.env.ALLOW_PRIVATE_NETWORKS;
      delete process.env.ALLOW_PRIVATE_NETWORKS;
      try {
        const res = await runFetchExternalApiMetrics(
          fetchExternalApiMetricsSchema.parse({
            mode: "rest",
            url: "https://169.254.169.254/latest/meta-data/",
            maxRetries: 0,
          }),
        );
        assert.equal(res.ok, false);
        assert.match(String("error" in res ? res.error : ""), /SSRF/);
      } finally {
        if (previous !== undefined) {
          process.env.ALLOW_PRIVATE_NETWORKS = previous;
        }
      }
    });
  });

  describe("append_structured_sheet_row", () => {
    it("validates and posts structured rows to webhook sink", async () => {
      const result = await mcpClient.callTool({
        name: "append_structured_sheet_row",
        arguments: {
          destination: "webhook",
          webhookUrl: `${baseUrl}/sheet-webhook`,
          recordType: "call_transcript",
          source: "deepgram-discovery-call",
          summary: "Client requested automated monthly margin reconciliation from Stripe + Ads.",
          metrics: { estimatedBudgetUsd: 15000, actionItems: 4 },
          tags: ["enterprise", "finance-ops"],
          idempotencyKey: "call-2026-11-30-01",
        },
      });
      assert.equal(result.isError, false);
      const payload = parseToolTextResult(result);
      assert.equal(payload.ok, true);
      assert.equal(payload.destination, "webhook");
      assert.ok(lastWebhookBody);
      assert.deepEqual(lastWebhookBody.columns, [...ROW_COLUMNS]);
      assert.equal((lastWebhookBody.row as string[]).length, 7);
      assert.equal(lastWebhookHeaders["x-idempotency-key"], "call-2026-11-30-01");
      assert.equal(lastWebhookHeaders["x-webhook-secret"], "unit_test_webhook_secret_value");
    });

    it("appends structured rows to Google Sheets API v4 with mocked fetch", async () => {
      const originalFetch = globalThis.fetch;
      let capturedUrl = "";
      let capturedAuth = "";
      process.env.GOOGLE_SHEETS_ACCESS_TOKEN = "unit_test_google_token_value";

      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        capturedUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const headers = (init?.headers ?? {}) as Record<string, string>;
        capturedAuth = headers.Authorization ?? "";
        return new Response(
          JSON.stringify({
            spreadsheetId: "sheet_test_123",
            updates: { updatedRange: "Sheet1!A2:G2", updatedRows: 1 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }) as typeof fetch;

      try {
        const result = await mcpClient.callTool({
          name: "append_structured_sheet_row",
          arguments: {
            destination: "google_sheets",
            spreadsheetId: "sheet_test_123",
            sheetRange: "Sheet1!A:G",
            recordType: "financial_report",
            source: "stripe-pnl",
            summary: "Monthly margin sync completed.",
            metrics: { revenueUsd: 52000, grossMarginPct: 73.2 },
            tags: ["monthly", "finance"],
          },
        });
        assert.equal(result.isError, false);
        const payload = parseToolTextResult(result);
        assert.equal(payload.ok, true);
        assert.equal(payload.destination, "google_sheets");
        assert.equal(payload.updatedRange, "Sheet1!A2:G2");
        assert.equal(payload.updatedRows, 1);
        assert.match(capturedUrl, /^https:\/\/sheets\.googleapis\.com\/v4\/spreadsheets\/sheet_test_123\/values\//);
        assert.equal(capturedAuth, "Bearer unit_test_google_token_value");
      } finally {
        globalThis.fetch = originalFetch;
        delete process.env.GOOGLE_SHEETS_ACCESS_TOKEN;
      }
    });

    it("returns a dryRun payload without writing externally", async () => {
      const dryRow = await runAppendStructuredSheetRow(
        appendStructuredSheetRowSchema.parse({
          source: "unit-test",
          summary: "Dry run check",
          dryRun: true,
        }),
      );
      assert.equal(dryRow.ok, true);
      assert.equal("dryRun" in dryRow && dryRow.dryRun, true);
    });

    it("returns an error when webhookUrl or spreadsheetId is missing", async () => {
      delete process.env.OPS_SHEET_WEBHOOK_URL;
      const missingWebhook = await mcpClient.callTool({
        name: "append_structured_sheet_row",
        arguments: {
          destination: "webhook",
          source: "unit-test",
          summary: "Missing webhook URL error case",
        },
      });
      assert.equal(missingWebhook.isError, true);
      const webhookPayload = parseToolTextResult(missingWebhook);
      assert.equal(webhookPayload.ok, false);
      assert.match(String(webhookPayload.error), /Missing webhookUrl/);

      delete process.env.GOOGLE_SHEETS_DEFAULT_ID;
      const missingSheet = await mcpClient.callTool({
        name: "append_structured_sheet_row",
        arguments: {
          destination: "google_sheets",
          source: "unit-test",
          summary: "Missing spreadsheetId error case",
        },
      });
      assert.equal(missingSheet.isError, true);
      const sheetPayload = parseToolTextResult(missingSheet);
      assert.equal(sheetPayload.ok, false);
      assert.match(String(sheetPayload.error), /Missing spreadsheetId/);
    });

    it("returns an error when the downstream webhook rejects the request", async () => {
      const result = await mcpClient.callTool({
        name: "append_structured_sheet_row",
        arguments: {
          destination: "webhook",
          webhookUrl: `${baseUrl}/sheet-webhook-error`,
          source: "unit-test",
          summary: "Simulated 400 webhook rejection",
        },
      });
      assert.equal(result.isError, true);
      const payload = parseToolTextResult(result);
      assert.equal(payload.ok, false);
      assert.equal(payload.status, 400);
      assert.equal(payload.retryable, false);
    });
  });

  describe("send_ops_alert", () => {
    it("builds and delivers Slack Block Kit ops alerts", async () => {
      const input = sendOpsAlertSchema.parse({
        severity: "warning",
        title: "Gross Margin Drift Detected",
        message: "Campaign CPA increased by 18% over the 7-day rolling baseline.",
        service: "ads-margin-watcher",
        environment: "production",
        metrics: { roas: 2.1, deltaPct: -18 },
        actionUrl: "https://aicostfinder.iareal.net",
        dedupeKey: "margin-drift-2026-11-30",
        webhookEnvVar: "TEST_SLACK_WEBHOOK",
      });
      const preview = buildSlackPayload(input, "2026-11-30T12:00:00.000Z");
      assert.match(preview.text, /^\[WARN\] Gross Margin Drift Detected/);

      const result = await mcpClient.callTool({
        name: "send_ops_alert",
        arguments: input,
      });
      assert.equal(result.isError, false);
      const payload = parseToolTextResult(result);
      assert.equal(payload.ok, true);
      assert.equal(payload.delivered, true);
      assert.ok(lastSlackBody);
      assert.ok(Array.isArray(lastSlackBody.blocks));
    });

    it("returns a dryRun Slack Block Kit payload without sending", async () => {
      const dryAlert = await runSendOpsAlert(
        sendOpsAlertSchema.parse({
          title: "Dry Run Alert",
          message: "Testing payload generation",
          dryRun: true,
        }),
      );
      assert.equal(dryAlert.ok, true);
      assert.equal("dryRun" in dryAlert && dryAlert.dryRun, true);
    });

    it("returns an error when the Slack webhook env var is not configured", async () => {
      delete process.env.MISSING_SLACK_WEBHOOK_FOR_TEST;
      const result = await mcpClient.callTool({
        name: "send_ops_alert",
        arguments: {
          severity: "critical",
          title: "Missing Webhook Env Var",
          message: "Should fail cleanly without throwing.",
          webhookEnvVar: "MISSING_SLACK_WEBHOOK_FOR_TEST",
        },
      });
      assert.equal(result.isError, true);
      const payload = parseToolTextResult(result);
      assert.equal(payload.ok, false);
      assert.equal(payload.delivered, false);
      assert.match(String(payload.error), /MISSING_SLACK_WEBHOOK_FOR_TEST/);
    });

    it("returns an error when the Slack webhook returns HTTP 403", async () => {
      const result = await mcpClient.callTool({
        name: "send_ops_alert",
        arguments: {
          severity: "critical",
          title: "Webhook Rejected Alert",
          message: "Simulated Slack webhook HTTP 403 failure.",
          webhookEnvVar: "TEST_SLACK_WEBHOOK_ERROR",
        },
      });
      assert.equal(result.isError, true);
      const payload = parseToolTextResult(result);
      assert.equal(payload.ok, false);
      assert.equal(payload.delivered, false);
      assert.equal(payload.status, 403);
      assert.equal(payload.retryable, false);
    });
  });

  describe("fetchWithRetry helper", () => {
    it("executes direct POST requests cleanly against local mock upstream", async () => {
      const ping = await fetchWithRetry(`${baseUrl}/graphql`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ query: "{ ok }" }),
        allowPrivateNetworks: true,
      });
      assert.equal(ping.status, 200);
    });
  });
});
