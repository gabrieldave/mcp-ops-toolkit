import crypto from "node:crypto";
import type { IncomingMessage } from "node:http";

export class HttpRequestError extends Error {
  readonly statusCode: number;

  constructor(statusCode: number, message: string) {
    super(message);
    this.name = "HttpRequestError";
    this.statusCode = statusCode;
  }
}

export function constantTimeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Validates Bearer token authentication for HTTP/SSE endpoints.
 * Fails closed when MCP_HTTP_AUTH_TOKEN is missing unless ALLOW_UNAUTHENTICATED_HTTP=true.
 */
export function isAuthorized(req: IncomingMessage, env: NodeJS.ProcessEnv = process.env): boolean {
  const expectedToken = env.MCP_HTTP_AUTH_TOKEN?.trim();
  if (!expectedToken) {
    return env.ALLOW_UNAUTHENTICATED_HTTP === "true";
  }
  const authHeader = req.headers.authorization ?? "";
  const prefix = "Bearer ";
  if (!authHeader.startsWith(prefix)) return false;
  return constantTimeEqual(authHeader.slice(prefix.length).trim(), expectedToken);
}

/**
 * Ensures HTTP transport fails closed at startup if MCP_HTTP_AUTH_TOKEN is unset
 * unless ALLOW_UNAUTHENTICATED_HTTP=true is explicitly opted in for local development.
 */
export function assertHttpAuthConfigured(env: NodeJS.ProcessEnv = process.env): void {
  const token = env.MCP_HTTP_AUTH_TOKEN?.trim();
  if (!token && env.ALLOW_UNAUTHENTICATED_HTTP !== "true") {
    throw new Error(
      "Refusing to start HTTP transport without MCP_HTTP_AUTH_TOKEN. Set MCP_HTTP_AUTH_TOKEN or explicitly set ALLOW_UNAUTHENTICATED_HTTP=true for local development.",
    );
  }
}

/**
 * Validates browser Origin headers to mitigate DNS rebinding / cross-site requests.
 * Non-browser clients omitting Origin are permitted (protected by Bearer token auth).
 */
export function isAllowedOrigin(req: IncomingMessage, env: NodeJS.ProcessEnv = process.env): boolean {
  const origin = req.headers.origin;
  if (!origin) return true;

  const allowedRaw = env.ALLOWED_HTTP_ORIGINS?.trim();
  if (allowedRaw) {
    const allowed = new Set(
      allowedRaw
        .split(",")
        .map((item) => item.trim())
        .filter(Boolean),
    );
    return allowed.has(origin);
  }

  try {
    const parsed = new URL(origin);
    return (
      (parsed.protocol === "http:" || parsed.protocol === "https:") &&
      (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1" || parsed.hostname === "[::1]")
    );
  } catch {
    return false;
  }
}

export async function readJsonBody(req: IncomingMessage, maxBytes = 1_048_576): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw new HttpRequestError(413, "Request body exceeds 1MB limit");
    }
    chunks.push(buf);
  }
  if (chunks.length === 0) return undefined;
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    throw new HttpRequestError(400, "Invalid JSON request body");
  }
}
