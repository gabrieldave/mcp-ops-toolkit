import net from "node:net";

export interface RetryableRequestOptions {
  method?: "GET" | "POST" | "PUT" | "PATCH";
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
  maxRetries?: number;
  baseDelayMs?: number;
  allowPrivateNetworks?: boolean;
}

export interface HttpResponseResult<T = unknown> {
  ok: boolean;
  status: number;
  headers: Record<string, string>;
  data: T;
  rawText: string;
  attempts: number;
  durationMs: number;
}

export class HttpClientError extends Error {
  readonly status?: number;
  readonly retryable: boolean;
  readonly attempts: number;
  readonly responsePreview?: string;

  constructor(
    message: string,
    opts: { status?: number; retryable: boolean; attempts: number; responsePreview?: string },
  ) {
    super(message);
    this.name = "HttpClientError";
    this.status = opts.status;
    this.retryable = opts.retryable;
    this.attempts = opts.attempts;
    this.responsePreview = opts.responsePreview;
  }
}

const PRIVATE_HOSTNAME_PATTERNS = [
  /^localhost$/i,
  /\.local$/i,
  /\.internal$/i,
  /^metadata\.google\.internal$/i,
];

function isPrivateIp(host: string): boolean {
  const cleaned = host.replace(/^\[|\]$/g, "");
  if (cleaned === "::1" || cleaned.startsWith("fc") || cleaned.startsWith("fd") || cleaned.startsWith("fe80")) {
    return true;
  }
  if (net.isIPv4(cleaned)) {
    const parts = cleaned.split(".").map(Number);
    const [a, b] = parts;
    if (a === 10) return true;
    if (a === 127) return true;
    if (a === 0) return true;
    if (a === 169 && b === 254) return true; // Cloud metadata / link-local
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
  }
  return false;
}

export function assertSafeUrl(rawUrl: string, allowPrivateNetworks = false): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new HttpClientError("Invalid URL format", { retryable: false, attempts: 0 });
  }

  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new HttpClientError(`Unsupported URL protocol: ${parsed.protocol}`, {
      retryable: false,
      attempts: 0,
    });
  }

  if (!allowPrivateNetworks) {
    if (parsed.protocol !== "https:") {
      throw new HttpClientError(
        "Plain HTTP is blocked by default. Use HTTPS or set ALLOW_PRIVATE_NETWORKS=true for local/private development.",
        { retryable: false, attempts: 0 },
      );
    }
    if (
      PRIVATE_HOSTNAME_PATTERNS.some((rx) => rx.test(parsed.hostname)) ||
      isPrivateIp(parsed.hostname)
    ) {
      throw new HttpClientError(
        `Access to private/metadata host "${parsed.hostname}" is blocked by SSRF protection.`,
        { retryable: false, attempts: 0 },
      );
    }
  }

  return parsed;
}

export function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 425 || status === 429 || (status >= 500 && status <= 599);
}

function parseRetryAfterMs(headerVal: string | null): number | null {
  if (!headerVal) return null;
  const seconds = Number(headerVal);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(seconds * 1000, 30_000);
  }
  const dateMs = Date.parse(headerVal);
  if (!Number.isNaN(dateMs)) {
    return Math.max(0, Math.min(dateMs - Date.now(), 30_000));
  }
  return null;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function sanitizePreview(text: string, maxLen = 400): string {
  return text
    .replace(
      /(sk-[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9]{8,}|eyJ[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{8,}|whsec_[A-Za-z0-9]{8,}|xox[baprs]-[A-Za-z0-9-]+)/g,
      "[REDACTED]",
    )
    .slice(0, maxLen);
}

export async function fetchWithRetry<T = unknown>(
  rawUrl: string,
  options: RetryableRequestOptions = {},
): Promise<HttpResponseResult<T>> {
  const allowPrivate =
    options.allowPrivateNetworks ?? process.env.ALLOW_PRIVATE_NETWORKS === "true";
  const url = assertSafeUrl(rawUrl, allowPrivate);

  const method = options.method ?? "GET";
  const timeoutMs = options.timeoutMs ?? 10_000;
  const maxRetries = options.maxRetries ?? 3;
  const baseDelayMs = options.baseDelayMs ?? 300;
  const startedAt = Date.now();

  let lastError: HttpClientError | null = null;

  for (let attempt = 1; attempt <= maxRetries + 1; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const response = await fetch(url, {
        method,
        headers: options.headers,
        body: options.body,
        signal: controller.signal,
      });

      const rawText = await response.text();
      const responseHeaders: Record<string, string> = {};
      response.headers.forEach((v, k) => {
        responseHeaders[k.toLowerCase()] = v;
      });

      if (!response.ok) {
        const retryable = isRetryableStatus(response.status);
        lastError = new HttpClientError(
          `Upstream HTTP ${response.status} ${response.statusText}`,
          {
            status: response.status,
            retryable,
            attempts: attempt,
            responsePreview: sanitizePreview(rawText),
          },
        );

        if (retryable && attempt <= maxRetries) {
          const retryAfterMs = parseRetryAfterMs(response.headers.get("retry-after"));
          const backoffMs =
            retryAfterMs ?? Math.round(baseDelayMs * Math.pow(2, attempt - 1) + Math.random() * 120);
          await sleep(backoffMs);
          continue;
        }

        throw lastError;
      }

      let data: unknown = rawText;
      const contentType = responseHeaders["content-type"] ?? "";
      if (contentType.includes("application/json") || rawText.trim().startsWith("{") || rawText.trim().startsWith("[")) {
        try {
          data = JSON.parse(rawText);
        } catch {
          data = rawText;
        }
      }

      return {
        ok: true,
        status: response.status,
        headers: responseHeaders,
        data: data as T,
        rawText,
        attempts: attempt,
        durationMs: Date.now() - startedAt,
      };
    } catch (err) {
      if (err instanceof HttpClientError) {
        throw err;
      }
      const isAbort = err instanceof Error && err.name === "AbortError";
      const message = isAbort
        ? `Request timed out after ${timeoutMs}ms`
        : err instanceof Error
          ? err.message
          : "Network request failed";

      lastError = new HttpClientError(message, {
        retryable: true,
        attempts: attempt,
      });

      if (attempt <= maxRetries) {
        const backoffMs = Math.round(baseDelayMs * Math.pow(2, attempt - 1) + Math.random() * 120);
        await sleep(backoffMs);
        continue;
      }
      throw lastError;
    } finally {
      clearTimeout(timer);
    }
  }

  throw lastError ?? new HttpClientError("Unexpected HTTP retry exhaustion", { retryable: false, attempts: maxRetries + 1 });
}

export function resolveEnvSecret(envVarName: string): string {
  if (!/^[A-Z][A-Z0-9_]{1,63}$/.test(envVarName)) {
    throw new Error(`Invalid environment variable name: "${envVarName}"`);
  }
  const value = process.env[envVarName]?.trim();
  if (!value) {
    throw new Error(`Required environment variable "${envVarName}" is not configured.`);
  }
  return value;
}

export function extractByDotPath(obj: unknown, dotPath: string): unknown {
  const parts = dotPath.split(".").filter(Boolean);
  let cursor: unknown = obj;
  for (const part of parts) {
    if (cursor === null || cursor === undefined) return undefined;
    if (Array.isArray(cursor) && /^\d+$/.test(part)) {
      cursor = cursor[Number(part)];
    } else if (typeof cursor === "object" && part in (cursor as Record<string, unknown>)) {
      cursor = (cursor as Record<string, unknown>)[part];
    } else {
      return undefined;
    }
  }
  return cursor;
}
