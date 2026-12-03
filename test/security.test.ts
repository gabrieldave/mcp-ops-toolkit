import assert from "node:assert/strict";
import http from "node:http";
import { Readable } from "node:stream";
import { describe, it } from "node:test";
import {
  assertSafeExtraHeaders,
  assertSafeUrl,
  assertSafeUrlWithDns,
  fetchWithRetry,
  HttpClientError,
  isPrivateIp,
  resolveEnvSecret,
  sanitizePreview,
} from "../src/lib/http.js";
import {
  assertHttpAuthConfigured,
  HttpRequestError,
  isAllowedOrigin,
  isAuthorized,
  readJsonBody,
} from "../src/lib/http-security.js";
import {
  appendStructuredSheetRowSchema,
  runAppendStructuredSheetRow,
  sanitizeSpreadsheetCell,
} from "../src/tools/append-sheet-row.js";
import {
  fetchExternalApiMetricsSchema,
  runFetchExternalApiMetrics,
} from "../src/tools/fetch-metrics.js";
import { assertSlackWebhookUrl } from "../src/tools/send-ops-alert.js";

function makeMockRequest(headers: http.IncomingHttpHeaders, body?: string): http.IncomingMessage {
  const stream = Readable.from(body !== undefined ? [Buffer.from(body, "utf8")] : []);
  return Object.assign(stream, { headers }) as unknown as http.IncomingMessage;
}

describe("Security Hardening Regression Suite", () => {
  it("blocks IPv4-mapped IPv6, CGNAT, unspecified IPv6, and localhost subdomains", () => {
    assert.equal(isPrivateIp("::ffff:127.0.0.1"), true);
    assert.equal(isPrivateIp("::ffff:7f00:1"), true);
    assert.equal(isPrivateIp("::ffff:a9fe:a9fe"), true);
    assert.equal(isPrivateIp("::"), true);
    assert.equal(isPrivateIp("100.64.0.1"), true);
    assert.equal(isPrivateIp("8.8.8.8"), false);

    assert.throws(() => assertSafeUrl("https://[::ffff:127.0.0.1]/admin"), /SSRF/);
    assert.throws(() => assertSafeUrl("https://[::ffff:169.254.169.254]/latest/meta-data/"), /SSRF/);
    assert.throws(() => assertSafeUrl("https://[::]/internal"), /SSRF/);
    assert.throws(() => assertSafeUrl("https://100.64.0.1/metrics"), /SSRF/);
    assert.throws(() => assertSafeUrl("https://api.localhost/metrics"), /SSRF/);
    assert.throws(() => assertSafeUrl("https://metadata.goog/computeMetadata/v1/"), /SSRF/);
  });

  it("blocks domains resolving via DNS to private/metadata IPs", async () => {
    await assert.rejects(
      () =>
        assertSafeUrlWithDns("https://evil.example.com/metrics", false, async () => [
          { address: "169.254.169.254", family: 4 },
        ]),
      /resolved to private\/metadata IP/,
    );

    await assert.rejects(
      () =>
        assertSafeUrlWithDns("https://dual-stack.example.com/metrics", false, async () => [
          { address: "93.184.216.34", family: 4 },
          { address: "::ffff:127.0.0.1", family: 6 },
        ]),
      /resolved to private\/metadata IP/,
    );

    const safe = await assertSafeUrlWithDns("https://api.example.com/metrics", false, async () => [
      { address: "93.184.216.34", family: 4 },
    ]);
    assert.equal(safe.hostname, "api.example.com");
  });

  it("enforces ALLOWED_OUTBOUND_HOSTS when configured", () => {
    const prev = process.env.ALLOWED_OUTBOUND_HOSTS;
    process.env.ALLOWED_OUTBOUND_HOSTS = "api.stripe.com,.googleapis.com";
    try {
      assert.doesNotThrow(() => assertSafeUrl("https://api.stripe.com/v1/charges"));
      assert.doesNotThrow(() => assertSafeUrl("https://sheets.googleapis.com/v4/spreadsheets"));
      assert.throws(() => assertSafeUrl("https://attacker.example.com/exfil"), /ALLOWED_OUTBOUND_HOSTS/);
    } finally {
      if (prev === undefined) delete process.env.ALLOWED_OUTBOUND_HOSTS;
      else process.env.ALLOWED_OUTBOUND_HOSTS = prev;
    }
  });

  it("blocks HTTP redirects and enforces maxResponseBytes in fetchWithRetry", async () => {
    const server = http.createServer((req, res) => {
      if (req.url === "/redirect") {
        res.writeHead(302, { Location: "http://169.254.169.254/latest/meta-data/" });
        res.end();
        return;
      }
      if (req.url === "/huge") {
        res.writeHead(200, { "Content-Type": "text/plain" });
        res.end("A".repeat(4096));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    const port = addr && typeof addr !== "string" ? addr.port : 0;
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      await assert.rejects(
        () =>
          fetchWithRetry(`${baseUrl}/redirect`, {
            allowPrivateNetworks: true,
            maxRetries: 1,
          }),
        (err: unknown) =>
          err instanceof HttpClientError &&
          err.status === 302 &&
          err.retryable === false &&
          /redirects/i.test(err.message),
      );

      await assert.rejects(
        () =>
          fetchWithRetry(`${baseUrl}/huge`, {
            allowPrivateNetworks: true,
            maxRetries: 0,
            maxResponseBytes: 512,
          }),
        (err: unknown) =>
          err instanceof HttpClientError &&
          err.retryable === false &&
          /exceeded maximum allowed size/i.test(err.message),
      );
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("blocks sensitive internal env vars and enforces allowlists in resolveEnvSecret", async () => {
    const prevAuth = process.env.MCP_HTTP_AUTH_TOKEN;
    const prevAllowed = process.env.ALLOWED_AUTH_ENV_VARS;
    const prevCustom = process.env.MY_ALLOWED_API_KEY;
    const prevOther = process.env.MY_UNLISTED_API_KEY;

    process.env.MCP_HTTP_AUTH_TOKEN = "dummy_http_auth_token_for_test";
    process.env.MY_ALLOWED_API_KEY = "dummy_allowed_key";
    process.env.MY_UNLISTED_API_KEY = "dummy_unlisted_key";
    process.env.ALLOWED_AUTH_ENV_VARS = "MY_ALLOWED_API_KEY";

    try {
      assert.throws(() => resolveEnvSecret("MCP_HTTP_AUTH_TOKEN"), /restricted/);
      assert.throws(() => resolveEnvSecret("GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY"), /restricted/);
      assert.equal(
        resolveEnvSecret("MY_ALLOWED_API_KEY", { allowlistEnvVar: "ALLOWED_AUTH_ENV_VARS" }),
        "dummy_allowed_key",
      );
      assert.throws(
        () => resolveEnvSecret("MY_UNLISTED_API_KEY", { allowlistEnvVar: "ALLOWED_AUTH_ENV_VARS" }),
        /ALLOWED_AUTH_ENV_VARS/,
      );

      // Verify fetch_external_api_metrics returns clean error object instead of throwing
      const res = await runFetchExternalApiMetrics(
        fetchExternalApiMetricsSchema.parse({
          url: "https://api.example.com/v1/metrics",
          authEnvVar: "MCP_HTTP_AUTH_TOKEN",
        }),
      );
      assert.equal(res.ok, false);
      assert.match(String("error" in res ? res.error : ""), /restricted/);
    } finally {
      if (prevAuth === undefined) delete process.env.MCP_HTTP_AUTH_TOKEN;
      else process.env.MCP_HTTP_AUTH_TOKEN = prevAuth;
      if (prevAllowed === undefined) delete process.env.ALLOWED_AUTH_ENV_VARS;
      else process.env.ALLOWED_AUTH_ENV_VARS = prevAllowed;
      if (prevCustom === undefined) delete process.env.MY_ALLOWED_API_KEY;
      else process.env.MY_ALLOWED_API_KEY = prevCustom;
      if (prevOther === undefined) delete process.env.MY_UNLISTED_API_KEY;
      else process.env.MY_UNLISTED_API_KEY = prevOther;
    }
  });

  it("rejects forbidden extraHeaders and CRLF injection", async () => {
    assert.throws(() => assertSafeExtraHeaders({ Authorization: "Bearer abc" }), /not allowed/);
    assert.throws(() => assertSafeExtraHeaders({ Host: "internal.corp" }), /not allowed/);
    assert.throws(() => assertSafeExtraHeaders({ Cookie: "session=1" }), /not allowed/);
    assert.throws(() => assertSafeExtraHeaders({ "X-Custom": "val\r\nInjected: 1" }), /Invalid HTTP header/);
    assert.doesNotThrow(() => assertSafeExtraHeaders({ "Stripe-Version": "2024-06-20" }));

    const res = await runFetchExternalApiMetrics(
      fetchExternalApiMetricsSchema.parse({
        url: "https://api.example.com/v1/metrics",
        extraHeaders: { Host: "evil.internal" },
        dryRun: true,
      }),
    );
    assert.equal(res.ok, false);
    assert.match(String("error" in res ? res.error : ""), /not allowed/);
  });

  it("restricts Slack webhook hosts to hooks.slack.com by default", () => {
    const prevPrivate = process.env.ALLOW_PRIVATE_NETWORKS;
    const prevCustom = process.env.ALLOW_CUSTOM_SLACK_WEBHOOK_HOSTS;
    delete process.env.ALLOW_PRIVATE_NETWORKS;
    delete process.env.ALLOW_CUSTOM_SLACK_WEBHOOK_HOSTS;

    try {
      assert.doesNotThrow(() =>
        assertSlackWebhookUrl("https://hooks.slack.com/services/T00000000/B00000000/testvalue"),
      );
      assert.throws(() => assertSlackWebhookUrl("https://attacker.example.com/hook"), /not allowed/);
      assert.throws(() => assertSlackWebhookUrl("http://hooks.slack.com/services/a/b/c"), /not allowed/);
    } finally {
      if (prevPrivate !== undefined) process.env.ALLOW_PRIVATE_NETWORKS = prevPrivate;
      if (prevCustom !== undefined) process.env.ALLOW_CUSTOM_SLACK_WEBHOOK_HOSTS = prevCustom;
    }
  });

  it("prevents Google Sheets formula injection using RAW input and cell neutralization", async () => {
    assert.equal(sanitizeSpreadsheetCell("=IMPORTDATA(\"https://evil.example\")"), "'=IMPORTDATA(\"https://evil.example\")");
    assert.equal(sanitizeSpreadsheetCell("+1+1"), "'+1+1");
    assert.equal(sanitizeSpreadsheetCell("-2+3"), "'-2+3");
    assert.equal(sanitizeSpreadsheetCell("@SUM(A1:A2)"), "'@SUM(A1:A2)");
    assert.equal(sanitizeSpreadsheetCell("Normal summary"), "Normal summary");

    const originalFetch = globalThis.fetch;
    const prevPrivate = process.env.ALLOW_PRIVATE_NETWORKS;
    process.env.ALLOW_PRIVATE_NETWORKS = "true";
    process.env.GOOGLE_SHEETS_ACCESS_TOKEN = "unit_test_google_token_value";

    let capturedUrl = "";
    let capturedBody = "";
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      capturedUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      capturedBody = typeof init?.body === "string" ? init.body : "";
      return new Response(JSON.stringify({ spreadsheetId: "sheet_1", updates: { updatedRows: 1 } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;

    try {
      const res = await runAppendStructuredSheetRow(
        appendStructuredSheetRowSchema.parse({
          destination: "google_sheets",
          spreadsheetId: "sheet_1",
          source: "=cmd",
          summary: "=HYPERLINK(\"https://evil.example\",\"click\")",
        }),
      );
      assert.equal(res.ok, true);
      assert.match(capturedUrl, /valueInputOption=RAW/);
      const parsedBody = JSON.parse(capturedBody) as { values: string[][] };
      assert.equal(parsedBody.values[0][2], "'=cmd");
      assert.equal(parsedBody.values[0][3], "'=HYPERLINK(\"https://evil.example\",\"click\")");
    } finally {
      globalThis.fetch = originalFetch;
      delete process.env.GOOGLE_SHEETS_ACCESS_TOKEN;
      if (prevPrivate === undefined) delete process.env.ALLOW_PRIVATE_NETWORKS;
      else process.env.ALLOW_PRIVATE_NETWORKS = prevPrivate;
    }
  });

  it("enforces fail-closed HTTP auth, Origin validation, and typed JSON body errors", async () => {
    assert.throws(() => assertHttpAuthConfigured({}), /Refusing to start HTTP transport/);
    assert.doesNotThrow(() => assertHttpAuthConfigured({ MCP_HTTP_AUTH_TOKEN: "secret_token_value" }));
    assert.doesNotThrow(() => assertHttpAuthConfigured({ ALLOW_UNAUTHENTICATED_HTTP: "true" }));

    assert.equal(isAuthorized(makeMockRequest({}), {}), false);
    assert.equal(isAuthorized(makeMockRequest({}), { ALLOW_UNAUTHENTICATED_HTTP: "true" }), true);
    assert.equal(
      isAuthorized(makeMockRequest({ authorization: "Bearer secret_token_value" }), {
        MCP_HTTP_AUTH_TOKEN: "secret_token_value",
      }),
      true,
    );
    assert.equal(
      isAuthorized(makeMockRequest({ authorization: "Bearer wrong_token_value" }), {
        MCP_HTTP_AUTH_TOKEN: "secret_token_value",
      }),
      false,
    );

    assert.equal(isAllowedOrigin(makeMockRequest({}), {}), true);
    assert.equal(isAllowedOrigin(makeMockRequest({ origin: "http://localhost:3000" }), {}), true);
    assert.equal(isAllowedOrigin(makeMockRequest({ origin: "https://evil.example.com" }), {}), false);
    assert.equal(
      isAllowedOrigin(makeMockRequest({ origin: "https://app.example.com" }), {
        ALLOWED_HTTP_ORIGINS: "https://app.example.com",
      }),
      true,
    );

    await assert.rejects(
      () => readJsonBody(makeMockRequest({}, "{not-valid-json")),
      (err: unknown) => err instanceof HttpRequestError && err.statusCode === 400,
    );

    await assert.rejects(
      () => readJsonBody(makeMockRequest({}, "x".repeat(64)), 16),
      (err: unknown) => err instanceof HttpRequestError && err.statusCode === 413,
    );
  });

  it("redacts Bearer, Basic, and key-value credentials in sanitizePreview", () => {
    const sample =
      'Authorization: Bearer dummy_bearer_token_123456; Basic dXNlcjpwYXNzMTIzNA==; "access_token":"dummy_access_987654"';
    const redacted = sanitizePreview(sample);
    assert.doesNotMatch(redacted, /dummy_bearer_token_123456/);
    assert.doesNotMatch(redacted, /dXNlcjpwYXNzMTIzNA==/);
    assert.doesNotMatch(redacted, /dummy_access_987654/);
    assert.match(redacted, /\[REDACTED\]/);
  });
});
