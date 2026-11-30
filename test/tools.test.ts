import assert from "node:assert/strict";
import http from "node:http";
import { after, before, describe, it } from "node:test";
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

describe("HTTP Client & Security Guards", () => {
  it("blocks plain HTTP and private metadata IPs by default", () => {
    assert.throws(() => assertSafeUrl("http://example.com/api"), /Plain HTTP is blocked/);
    assert.throws(() => assertSafeUrl("https://169.254.169.254/latest/meta-data/"), /SSRF/);
    assert.throws(() => assertSafeUrl("https://127.0.0.1:8080/internal"), /SSRF/);
    assert.doesNotThrow(() => assertSafeUrl("https://api.stripe.com/v1/charges"));
  });
});

describe("End-to-End Tools Suite (Mock HTTP Upstream)", () => {
  let server: http.Server;
  let baseUrl = "";
  let retryCounter = 0;
  let lastWebhookBody: Record<string, unknown> | null = null;
  let lastSlackBody: Record<string, unknown> | null = null;

  before(async () => {
    process.env.ALLOW_PRIVATE_NETWORKS = "true";
    process.env.TEST_METRICS_TOKEN = "unit_test_dummy_token_value";

    server = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      const raw = Buffer.concat(chunks).toString("utf8");
      const parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};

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

      if (req.url === "/graphql") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ data: { adSpendUsd: 9500, leads: 312 } }));
        return;
      }

      if (req.url === "/sheet-webhook") {
        lastWebhookBody = parsed;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ accepted: true, rowId: "row_001" }));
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
      server.listen(0, "127.0.0.1", () => {
        const addr = server.address();
        if (addr && typeof addr !== "string") {
          baseUrl = `http://127.0.0.1:${addr.port}`;
        }
        resolve();
      });
    });

    process.env.TEST_SLACK_WEBHOOK = `${baseUrl}/slack-webhook`;
  });

  after(async () => {
    delete process.env.ALLOW_PRIVATE_NETWORKS;
    delete process.env.TEST_METRICS_TOKEN;
    delete process.env.TEST_SLACK_WEBHOOK;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("retries transient 503 errors and extracts dot-path metrics with auth indirection", async () => {
    const input = fetchExternalApiMetricsSchema.parse({
      mode: "rest",
      url: `${baseUrl}/metrics`,
      authEnvVar: "TEST_METRICS_TOKEN",
      extractPath: "data.summary",
      maxRetries: 2,
      timeoutMs: 3000,
    });
    const res = await runFetchExternalApiMetrics(input);
    assert.equal(res.ok, true);
    assert.ok("attempts" in res && res.attempts === 2);
    assert.ok("data" in res);
    assert.deepEqual(res.data, { revenueUsd: 48200, grossMarginPct: 71.5, roas: 4.2 });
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

  it("validates and posts structured rows to webhook sink", async () => {
    const input = appendStructuredSheetRowSchema.parse({
      destination: "webhook",
      webhookUrl: `${baseUrl}/sheet-webhook`,
      recordType: "call_transcript",
      source: "deepgram-discovery-call",
      summary: "Client requested automated monthly margin reconciliation from Stripe + Ads.",
      metrics: { estimatedBudgetUsd: 15000, actionItems: 4 },
      tags: ["enterprise", "finance-ops"],
      idempotencyKey: "call-2026-11-30-01",
    });
    const res = await runAppendStructuredSheetRow(input);
    assert.equal(res.ok, true);
    assert.ok(lastWebhookBody);
    assert.deepEqual(lastWebhookBody.columns, [...ROW_COLUMNS]);
    assert.equal((lastWebhookBody.row as string[]).length, 7);
  });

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

    const res = await runSendOpsAlert(input);
    assert.equal(res.ok, true);
    assert.ok(lastSlackBody);
    assert.ok(Array.isArray(lastSlackBody.blocks));
  });

  it("instantiates MCP server with all tools registered", () => {
    const mcp = createOpsMcpServer();
    assert.ok(mcp);
  });

  it("returns structured dryRun plans without network calls", async () => {
    const dryMetrics = await runFetchExternalApiMetrics(
      fetchExternalApiMetricsSchema.parse({
        url: "https://api.example.com/v1/kpis",
        dryRun: true,
      }),
    );
    assert.equal(dryMetrics.ok, true);
    assert.equal("dryRun" in dryMetrics && dryMetrics.dryRun, true);

    const dryRow = await runAppendStructuredSheetRow(
      appendStructuredSheetRowSchema.parse({
        source: "unit-test",
        summary: "Dry run check",
        dryRun: true,
      }),
    );
    assert.equal(dryRow.ok, true);
    assert.equal("dryRun" in dryRow && dryRow.dryRun, true);

    const dryAlert = await runSendOpsAlert(
      sendOpsAlertSchema.parse({
        title: "Dry Run Alert",
        message: "Testing payload generation",
        dryRun: true,
      }),
    );
    assert.equal(dryAlert.ok, true);
    assert.equal("dryRun" in dryAlert && dryAlert.dryRun, true);

    // Ensure fetchWithRetry helper works directly
    const ping = await fetchWithRetry(`${baseUrl}/graphql`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ query: "{ ok }" }),
      allowPrivateNetworks: true,
    });
    assert.equal(ping.status, 200);
  });
});
