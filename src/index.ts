#!/usr/bin/env node
import http, { ServerResponse } from "node:http";
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  assertHttpAuthConfigured,
  HttpRequestError,
  isAllowedOrigin,
  isAuthorized,
  readJsonBody,
} from "./lib/http-security.js";
import { createOpsMcpServer, SERVER_NAME, SERVER_VERSION } from "./server.js";

const MAX_SSE_SESSIONS = Math.max(1, Number(process.env.MAX_SSE_SESSIONS ?? 100));

function sendJson(res: ServerResponse, statusCode: number, body: Record<string, unknown>): void {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(payload),
    "Cache-Control": "no-store",
  });
  res.end(payload);
}

async function startStdio(): Promise<void> {
  const server = createOpsMcpServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error(`[${SERVER_NAME}] v${SERVER_VERSION} running on stdio transport`);
}

async function startHttpServer(): Promise<void> {
  assertHttpAuthConfigured();

  const port = Number(process.env.PORT ?? process.env.MCP_PORT ?? 3000);
  const host = process.env.HOST ?? "127.0.0.1";
  const startedAt = Date.now();
  const sseSessions = new Map<string, SSEServerTransport>();

  const httpServer = http.createServer(async (req, res) => {
    try {
      const reqUrl = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
      const pathname = reqUrl.pathname;

      if (req.method === "GET" && pathname === "/api/health") {
        sendJson(res, 200, {
          status: "ok",
          service: SERVER_NAME,
          version: SERVER_VERSION,
          transport: "http+sse",
          uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
          activeSseSessions: sseSessions.size,
        });
        return;
      }

      if (!isAllowedOrigin(req)) {
        sendJson(res, 403, { error: "Forbidden: Origin not allowed" });
        return;
      }

      if (!isAuthorized(req)) {
        sendJson(res, 401, { error: "Unauthorized: valid Bearer token required" });
        return;
      }

      // Modern Streamable HTTP MCP endpoint (/mcp) — stateless per request for container resilience
      if (pathname === "/mcp") {
        const parsedBody =
          req.method === "POST" ? await readJsonBody(req) : undefined;
        const server = createOpsMcpServer();
        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: undefined,
        });
        res.on("close", () => {
          void transport.close();
          void server.close();
        });
        await server.connect(transport);
        await transport.handleRequest(req, res, parsedBody);
        return;
      }

      // Legacy SSE transport compatibility (/sse + /messages)
      if (req.method === "GET" && pathname === "/sse") {
        if (sseSessions.size >= MAX_SSE_SESSIONS) {
          sendJson(res, 503, { error: "Too many active SSE sessions" });
          return;
        }
        req.setTimeout(0);
        const transport = new SSEServerTransport("/messages", res);
        const server = createOpsMcpServer();
        sseSessions.set(transport.sessionId, transport);
        res.on("close", () => {
          sseSessions.delete(transport.sessionId);
          void server.close();
        });
        await server.connect(transport);
        return;
      }

      if (req.method === "POST" && pathname === "/messages") {
        const sessionId = reqUrl.searchParams.get("sessionId") ?? "";
        const transport = sseSessions.get(sessionId);
        if (!transport) {
          sendJson(res, 404, { error: "Unknown or expired SSE sessionId" });
          return;
        }
        const parsedBody = await readJsonBody(req);
        await transport.handlePostMessage(req, res, parsedBody);
        return;
      }

      sendJson(res, 404, {
        error: "Not Found",
        endpoints: ["GET /api/health", "POST|GET|DELETE /mcp", "GET /sse", "POST /messages"],
      });
    } catch (err) {
      if (!res.headersSent) {
        if (err instanceof HttpRequestError) {
          sendJson(res, err.statusCode, { error: err.message });
        } else {
          console.error(`[${SERVER_NAME}] Unhandled HTTP error:`, err);
          sendJson(res, 500, { error: "Internal Server Error" });
        }
      }
    }
  });

  httpServer.headersTimeout = 15_000;
  httpServer.keepAliveTimeout = 60_000;

  httpServer.listen(port, host, () => {
    console.error(
      `[${SERVER_NAME}] v${SERVER_VERSION} listening on http://${host}:${port} (GET /api/health, /mcp, /sse)`,
    );
  });

  const shutdown = () => {
    for (const transport of sseSessions.values()) {
      void transport.close();
    }
    sseSessions.clear();
    httpServer.close(() => process.exit(0));
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

const useHttp =
  process.argv.includes("--http") ||
  (process.env.MCP_TRANSPORT ?? "stdio").toLowerCase() === "http";

(useHttp ? startHttpServer() : startStdio()).catch((err) => {
  console.error(`[${SERVER_NAME}] Fatal startup error:`, err);
  process.exit(1);
});
