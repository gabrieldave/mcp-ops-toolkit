import { z } from "zod";
import {
  assertSafeExtraHeaders,
  extractByDotPath,
  fetchWithRetry,
  HttpClientError,
  resolveEnvSecret,
} from "../lib/http.js";

export const fetchExternalApiMetricsSchema = z.object({
  mode: z.enum(["rest", "graphql"]).default("rest").describe("API protocol mode: REST or GraphQL."),
  url: z.string().url().describe("Target HTTPS endpoint URL (financial, SaaS, or ads metrics API)."),
  method: z
    .enum(["GET", "POST"])
    .default("GET")
    .describe("HTTP method for REST requests. GraphQL automatically uses POST."),
  queryParams: z
    .record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
    .optional()
    .describe("Optional URL query parameters for REST endpoints."),
  graphqlQuery: z
    .string()
    .min(1)
    .optional()
    .describe("GraphQL query or mutation document (required when mode='graphql')."),
  graphqlVariables: z
    .record(z.string(), z.unknown())
    .optional()
    .describe("Optional variables object for GraphQL requests."),
  body: z
    .record(z.string(), z.unknown())
    .optional()
    .describe("Optional JSON request body for REST POST requests."),
  authEnvVar: z
    .string()
    .regex(/^[A-Z][A-Z0-9_]{1,63}$/)
    .optional()
    .describe(
      "Environment variable name storing the API token/key (e.g., STRIPE_API_KEY, META_ADS_TOKEN). Keeps secrets out of LLM context.",
    ),
  authScheme: z
    .enum(["Bearer", "Basic", "ApiKey", "None"])
    .default("Bearer")
    .describe("Authorization header scheme when authEnvVar is provided."),
  authHeaderName: z
    .string()
    .min(1)
    .max(64)
    .default("Authorization")
    .describe("Header name for credentials (default: Authorization; e.g., X-API-Key for ApiKey)."),
  extraHeaders: z
    .record(z.string(), z.string())
    .optional()
    .describe("Optional non-secret request headers (e.g., Stripe-Version, X-Account-Id)."),
  extractPath: z
    .string()
    .optional()
    .describe(
      "Optional dot-notation path to extract a focused metric slice from the JSON response (e.g., 'data.summary').",
    ),
  timeoutMs: z
    .number()
    .int()
    .min(500)
    .max(60_000)
    .default(10_000)
    .describe("Per-attempt HTTP timeout in milliseconds."),
  maxRetries: z
    .number()
    .int()
    .min(0)
    .max(5)
    .default(3)
    .describe("Maximum exponential-backoff retry attempts on 429/5xx/network errors."),
  dryRun: z
    .boolean()
    .default(false)
    .describe("When true, validates parameters and returns the sanitized request plan without calling the API."),
});

export type FetchExternalApiMetricsInput = z.infer<typeof fetchExternalApiMetricsSchema>;

export async function runFetchExternalApiMetrics(input: FetchExternalApiMetricsInput) {
  if (input.mode === "graphql" && !input.graphqlQuery) {
    return {
      ok: false,
      error: "graphqlQuery is required when mode is 'graphql'.",
      retryable: false,
    };
  }

  const targetUrl = new URL(input.url);
  if (input.queryParams) {
    for (const [key, value] of Object.entries(input.queryParams)) {
      targetUrl.searchParams.set(key, String(value));
    }
  }

  const method = input.mode === "graphql" ? "POST" : input.method;
  try {
    assertSafeExtraHeaders(input.extraHeaders);
  } catch (err) {
    return {
      ok: false,
      mode: input.mode,
      url: targetUrl.toString(),
      retryable: false,
      error: err instanceof Error ? err.message : "Invalid extraHeaders.",
    };
  }

  const headers: Record<string, string> = {
    Accept: "application/json",
    "User-Agent": "mcp-ops-toolkit/1.0.0",
    ...(input.extraHeaders ?? {}),
  };

  let authConfigured = false;
  if (input.authEnvVar && input.authScheme !== "None") {
    if (!input.dryRun) {
      try {
        const secret = resolveEnvSecret(input.authEnvVar, {
          allowlistEnvVar: "ALLOWED_AUTH_ENV_VARS",
        });
        headers[input.authHeaderName] =
          input.authScheme === "ApiKey" ? secret : `${input.authScheme} ${secret}`;
      } catch (err) {
        return {
          ok: false,
          mode: input.mode,
          url: targetUrl.toString(),
          retryable: false,
          error: err instanceof Error ? err.message : "Failed to resolve authentication secret.",
        };
      }
    }
    authConfigured = true;
  }

  let body: string | undefined;
  if (input.mode === "graphql") {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify({
      query: input.graphqlQuery,
      variables: input.graphqlVariables ?? {},
    });
  } else if (method === "POST" && input.body !== undefined) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(input.body);
  }

  if (input.dryRun) {
    return {
      ok: true,
      dryRun: true,
      requestPlan: {
        mode: input.mode,
        method,
        url: targetUrl.toString(),
        authConfigured,
        authEnvVar: input.authEnvVar ?? null,
        authHeaderName: authConfigured ? input.authHeaderName : null,
        extractPath: input.extractPath ?? null,
        timeoutMs: input.timeoutMs,
        maxRetries: input.maxRetries,
        hasBody: body !== undefined,
      },
    };
  }

  try {
    const res = await fetchWithRetry<Record<string, unknown>>(targetUrl.toString(), {
      method,
      headers,
      body,
      timeoutMs: input.timeoutMs,
      maxRetries: input.maxRetries,
    });

    const graphqlErrors =
      input.mode === "graphql" &&
      res.data &&
      typeof res.data === "object" &&
      "errors" in res.data &&
      Array.isArray(res.data.errors)
        ? res.data.errors
        : undefined;

    const payload = input.extractPath ? extractByDotPath(res.data, input.extractPath) : res.data;

    return {
      ok: !graphqlErrors || graphqlErrors.length === 0,
      mode: input.mode,
      url: targetUrl.toString(),
      status: res.status,
      attempts: res.attempts,
      durationMs: res.durationMs,
      extractPath: input.extractPath ?? null,
      data: payload,
      ...(graphqlErrors ? { graphqlErrors } : {}),
    };
  } catch (err) {
    if (err instanceof HttpClientError) {
      return {
        ok: false,
        mode: input.mode,
        url: targetUrl.toString(),
        status: err.status ?? null,
        attempts: err.attempts,
        retryable: err.retryable,
        error: err.message,
        responsePreview: err.responsePreview ?? null,
      };
    }
    return {
      ok: false,
      mode: input.mode,
      url: targetUrl.toString(),
      retryable: false,
      error: err instanceof Error ? err.message : "Unknown error fetching external metrics.",
    };
  }
}
