import dns from "node:dns/promises";
import net from "node:net";

export type DnsLookupFn = (
  hostname: string,
  options: { all: true; verbatim: true },
) => Promise<Array<{ address: string; family: number }>>;

export interface RetryableRequestOptions {
  method?: "GET" | "POST" | "PUT" | "PATCH";
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
  maxRetries?: number;
  baseDelayMs?: number;
  maxResponseBytes?: number;
  allowPrivateNetworks?: boolean;
  dnsLookup?: DnsLookupFn;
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

const DEFAULT_MAX_RESPONSE_BYTES = 5 * 1024 * 1024; // 5 MiB

const PRIVATE_HOSTNAME_PATTERNS = [
  /(^|\.)localhost$/i,
  /\.local$/i,
  /\.internal$/i,
  /^metadata\.google\.internal$/i,
  /^metadata\.goog$/i,
];

const FORBIDDEN_EXTRA_HEADERS = new Set([
  "host",
  "authorization",
  "proxy-authorization",
  "cookie",
  "set-cookie",
  "content-length",
  "transfer-encoding",
  "connection",
  "upgrade",
  "x-forwarded-for",
  "x-real-ip",
]);

const DENIED_SECRET_ENV_VARS = new Set([
  "MCP_HTTP_AUTH_TOKEN",
  "GOOGLE_SERVICE_ACCOUNT_JSON",
  "GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY",
  "GOOGLE_SERVICE_ACCOUNT_EMAIL",
  "GOOGLE_SHEETS_ACCESS_TOKEN",
  "OPS_SHEET_WEBHOOK_SECRET",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
  "GITHUB_TOKEN",
  "GH_TOKEN",
  "NPM_TOKEN",
  "NODE_OPTIONS",
  "PATH",
  "HOME",
  "USER",
  "SHELL",
]);

function isPrivateIpv4(ip: string): boolean {
  if (!net.isIPv4(ip)) return false;
  const [a, b] = ip.split(".").map(Number);
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8 (RFC 1918)
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT / Tailscale)
  if (a === 127) return true; // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (cloud metadata / link-local)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 (RFC 1918)
  if (a === 192 && b === 0) return true; // 192.0.0.0/24 & 192.0.2.0/24
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 (RFC 1918)
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 (benchmarking)
  if (a >= 224) return true; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved/broadcast
  return false;
}

function extractMappedIpv4FromIpv6(cleaned: string): string | null {
  // Dotted form: ::ffff:127.0.0.1
  const dotted = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(cleaned);
  if (dotted) {
    return dotted[1];
  }
  // Normalized hex form produced by Node URL parser: ::ffff:7f00:1 or 0:0:0:0:0:ffff:7f00:1
  const hex = /^(?:(?:0+:){5}|::)ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(cleaned);
  if (hex) {
    const hi = parseInt(hex[1], 16);
    const lo = parseInt(hex[2], 16);
    return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
  }
  return null;
}

export function isPrivateIp(host: string): boolean {
  const cleaned = host.replace(/^\[|\]$/g, "").toLowerCase();

  if (net.isIPv4(cleaned)) {
    return isPrivateIpv4(cleaned);
  }

  if (net.isIPv6(cleaned)) {
    const mappedV4 = extractMappedIpv4FromIpv6(cleaned);
    if (mappedV4) {
      return isPrivateIpv4(mappedV4);
    }
    if (
      cleaned === "::" ||
      cleaned === "::1" ||
      /^(0+:){7}0+$/.test(cleaned) ||
      /^(0+:){7}0*1$/.test(cleaned) ||
      cleaned.startsWith("fc") ||
      cleaned.startsWith("fd") ||
      /^fe[89ab]/.test(cleaned) ||
      cleaned.startsWith("ff")
    ) {
      return true;
    }
  }

  return false;
}

function isHostAllowedByAllowlist(hostname: string, allowlistRaw: string): boolean {
  const normalizedHost = hostname.toLowerCase();
  const entries = allowlistRaw
    .split(",")
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean);

  if (entries.length === 0) return true;

  return entries.some((pattern) => {
    if (pattern.startsWith(".")) {
      return normalizedHost === pattern.slice(1) || normalizedHost.endsWith(pattern);
    }
    return normalizedHost === pattern;
  });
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

    const allowlist = process.env.ALLOWED_OUTBOUND_HOSTS?.trim();
    if (allowlist && !isHostAllowedByAllowlist(parsed.hostname, allowlist)) {
      throw new HttpClientError(
        `Outbound host "${parsed.hostname}" is not permitted by ALLOWED_OUTBOUND_HOSTS.`,
        { retryable: false, attempts: 0 },
      );
    }
  }

  return parsed;
}

export async function assertSafeUrlWithDns(
  rawUrl: string,
  allowPrivateNetworks = false,
  lookupFn: DnsLookupFn = dns.lookup,
): Promise<URL> {
  const parsed = assertSafeUrl(rawUrl, allowPrivateNetworks);
  if (allowPrivateNetworks) {
    return parsed;
  }

  const hostWithoutBrackets = parsed.hostname.replace(/^\[|\]$/g, "");
  if (net.isIP(hostWithoutBrackets) !== 0) {
    return parsed;
  }

  let resolved: Array<{ address: string; family: number }>;
  try {
    resolved = await lookupFn(hostWithoutBrackets, { all: true, verbatim: true });
  } catch (err) {
    throw new HttpClientError(
      `DNS lookup failed for "${parsed.hostname}": ${err instanceof Error ? err.message : "unknown error"}`,
      { retryable: true, attempts: 0 },
    );
  }

  if (resolved.length === 0) {
    throw new HttpClientError(`DNS lookup returned no addresses for "${parsed.hostname}".`, {
      retryable: false,
      attempts: 0,
    });
  }

  for (const record of resolved) {
    if (isPrivateIp(record.address)) {
      throw new HttpClientError(
        `Host "${parsed.hostname}" resolved to private/metadata IP "${record.address}" and is blocked by SSRF protection.`,
        { retryable: false, attempts: 0 },
      );
    }
  }

  return parsed;
}

export function assertSafeExtraHeaders(headers?: Record<string, string>): void {
  if (!headers) return;
  for (const [name, value] of Object.entries(headers)) {
    const normalized = name.trim().toLowerCase();
    if (!normalized || /[\r\n:]/.test(name) || /[\r\n]/.test(value)) {
      throw new HttpClientError(`Invalid HTTP header name or value: "${name}"`, {
        retryable: false,
        attempts: 0,
      });
    }
    if (FORBIDDEN_EXTRA_HEADERS.has(normalized)) {
      throw new HttpClientError(
        `Header "${name}" is not allowed in extraHeaders. Use authEnvVar for authentication credentials.`,
        { retryable: false, attempts: 0 },
      );
    }
  }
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
      /(sk-[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9]{8,}|gho_[A-Za-z0-9]{8,}|AIza[0-9A-Za-z_-]{20,}|AKIA[0-9A-Z]{16}|eyJ[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{8,}|whsec_[A-Za-z0-9]{8,}|xox[baprs]-[A-Za-z0-9-]+)/g,
      "[REDACTED]",
    )
    .replace(/(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 [REDACTED]")
    .replace(
      /((?:api[_-]?key|access[_-]?token|client[_-]?secret|password|secret)["'\s:=]+)([^\s"'&,;}]{6,})/gi,
      "$1[REDACTED]",
    )
    .slice(0, maxLen);
}

async function readBoundedResponseText(
  response: Response,
  maxBytes: number,
  attempt: number,
): Promise<string> {
  if (!response.body) {
    const text = await response.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      throw new HttpClientError(`Upstream response exceeded maximum allowed size of ${maxBytes} bytes.`, {
        status: response.status,
        retryable: false,
        attempts: attempt,
      });
    }
    return text;
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          await reader.cancel().catch(() => undefined);
          throw new HttpClientError(
            `Upstream response exceeded maximum allowed size of ${maxBytes} bytes.`,
            {
              status: response.status,
              retryable: false,
              attempts: attempt,
            },
          );
        }
        chunks.push(value);
      }
    }
  } finally {
    reader.releaseLock();
  }

  return Buffer.concat(chunks).toString("utf8");
}

export async function fetchWithRetry<T = unknown>(
  rawUrl: string,
  options: RetryableRequestOptions = {},
): Promise<HttpResponseResult<T>> {
  const allowPrivate =
    options.allowPrivateNetworks ?? process.env.ALLOW_PRIVATE_NETWORKS === "true";
  const url = await assertSafeUrlWithDns(rawUrl, allowPrivate, options.dnsLookup);

  const method = options.method ?? "GET";
  const timeoutMs = options.timeoutMs ?? 10_000;
  const maxRetries = options.maxRetries ?? 3;
  const baseDelayMs = options.baseDelayMs ?? 300;
  const maxResponseBytes = options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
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
        redirect: "manual",
        signal: controller.signal,
      });

      if (response.status >= 300 && response.status < 400) {
        throw new HttpClientError(
          `HTTP redirects (${response.status}) are blocked to prevent SSRF bypass.`,
          {
            status: response.status,
            retryable: false,
            attempts: attempt,
          },
        );
      }

      const rawText = await readBoundedResponseText(response, maxResponseBytes, attempt);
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
      if (
        contentType.includes("application/json") ||
        rawText.trim().startsWith("{") ||
        rawText.trim().startsWith("[")
      ) {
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

  throw (
    lastError ??
    new HttpClientError("Unexpected HTTP retry exhaustion", { retryable: false, attempts: maxRetries + 1 })
  );
}

export interface ResolveEnvSecretOptions {
  allowlistEnvVar?: string;
}

export function resolveEnvSecret(envVarName: string, options: ResolveEnvSecretOptions = {}): string {
  if (!/^[A-Z][A-Z0-9_]{1,63}$/.test(envVarName)) {
    throw new Error(`Invalid environment variable name: "${envVarName}"`);
  }

  if (DENIED_SECRET_ENV_VARS.has(envVarName)) {
    throw new Error(
      `Environment variable "${envVarName}" is restricted and cannot be accessed by tool parameters.`,
    );
  }

  if (options.allowlistEnvVar) {
    const rawAllowlist = process.env[options.allowlistEnvVar]?.trim();
    if (rawAllowlist) {
      const allowed = new Set(
        rawAllowlist
          .split(",")
          .map((item) => item.trim())
          .filter(Boolean),
      );
      if (!allowed.has(envVarName)) {
        throw new Error(
          `Environment variable "${envVarName}" is not permitted by ${options.allowlistEnvVar}.`,
        );
      }
    }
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
