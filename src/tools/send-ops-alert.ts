import { createHash, createHmac } from "node:crypto";
import { z } from "zod";
import { fetchWithRetry, HttpClientError, resolveEnvSecret } from "../lib/http.js";

const idempotencyScopeSchema = z.object({
  channel: z.string().min(1).max(80),
  week: z
    .string()
    .regex(/^\d{4}-W(?:0[1-9]|[1-4]\d|5[0-3])$/),
  reportType: z.string().min(1).max(64).regex(/^[a-z0-9_-]+$/),
});

export const sendOpsAlertSchema = z.object({
  severity: z
    .enum(["info", "success", "warning", "critical"])
    .default("info")
    .describe("Operational severity level mapped to Slack Block Kit visual cues."),
  title: z.string().min(1).max(150).describe("Short alert headline."),
  message: z.string().min(1).max(3000).describe("Detailed diagnostic or operational summary."),
  service: z
    .string()
    .min(1)
    .max(80)
    .default("mcp-ops-toolkit")
    .describe("Originating service, workflow, or pipeline name."),
  environment: z
    .enum(["production", "staging", "development"])
    .default("production")
    .describe("Target runtime environment."),
  metrics: z
    .record(z.union([z.string(), z.number(), z.boolean()]))
    .optional()
    .describe("Optional compact key-value metrics displayed as structured Slack fields."),
  actionUrl: z
    .string()
    .url()
    .optional()
    .describe("Optional runbook, dashboard, or workflow execution URL."),
  dedupeKey: z
    .string()
    .max(128)
    .optional()
    .describe("Optional correlation key displayed in the Slack alert footer."),
  idempotencyScope: idempotencyScopeSchema
    .optional()
    .describe(
      "Optional durable deduplication scope. When set, PostgreSQL permits one alert per channel, ISO week, and report type.",
    ),
  webhookEnvVar: z
    .string()
    .regex(/^[A-Z][A-Z0-9_]{1,63}$/)
    .default("SLACK_WEBHOOK_URL")
    .describe("Environment variable storing the Slack Incoming Webhook URL."),
  dryRun: z
    .boolean()
    .default(false)
    .describe("When true, returns the formatted Slack Block Kit payload without sending."),
});

export type SendOpsAlertInput = z.infer<typeof sendOpsAlertSchema>;

const SEVERITY_BADGE: Record<SendOpsAlertInput["severity"], string> = {
  info: "INFO",
  success: "OK",
  warning: "WARN",
  critical: "CRITICAL",
};

type DeliveryStatus = "pending" | "sent" | "uncertain" | "failed";

interface IdempotencyRow {
  id?: string;
  status?: DeliveryStatus;
}

interface IdempotencyStoreConfig {
  tableUrl: URL;
  jwtSecret: string;
}

function base64Url(value: string): string {
  return Buffer.from(value).toString("base64url");
}

function createPostgrestJwt(secret: string): string {
  const now = Math.floor(Date.now() / 1000);
  const header = base64Url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const payload = base64Url(
    JSON.stringify({
      role: "ops_alert_service",
      iat: now,
      exp: now + 300,
    }),
  );
  const unsigned = `${header}.${payload}`;
  const signature = createHmac("sha256", secret).update(unsigned).digest("base64url");
  return `${unsigned}.${signature}`;
}

function getIdempotencyStoreConfig(): IdempotencyStoreConfig {
  const tableUrl = new URL(resolveEnvSecret("OPS_ALERTS_REST_URL"));
  if (tableUrl.protocol !== "https:" && tableUrl.protocol !== "http:") {
    throw new Error("OPS_ALERTS_REST_URL must use HTTP or HTTPS.");
  }
  if (tableUrl.username || tableUrl.password || tableUrl.hash) {
    throw new Error("OPS_ALERTS_REST_URL must not contain credentials or a URL fragment.");
  }
  tableUrl.search = "";

  const jwtSecret = resolveEnvSecret("OPS_ALERTS_JWT_SECRET");
  if (jwtSecret.length < 32) {
    throw new Error("OPS_ALERTS_JWT_SECRET must contain at least 32 characters.");
  }

  return { tableUrl, jwtSecret };
}

function buildDedupeKey(scope: SendOpsAlertInput["idempotencyScope"]): string | undefined {
  if (!scope) return undefined;
  return createHash("sha256")
    .update(JSON.stringify([scope.channel, scope.week, scope.reportType]))
    .digest("hex");
}

async function postgrestRequest<T>(
  config: IdempotencyStoreConfig,
  url: URL,
  method: "GET" | "POST" | "PATCH",
  body?: Record<string, unknown>,
  maxRetries = 0,
) {
  const token = createPostgrestJwt(config.jwtSecret);
  return fetchWithRetry<T>(url.toString(), {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/json",
      "Content-Type": "application/json",
      Prefer: method === "POST" ? "resolution=ignore-duplicates,return=representation" : "return=minimal",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    timeoutMs: 8_000,
    maxRetries,
    // This URL is an operator-configured internal PostgREST endpoint, never an agent argument.
    allowPrivateNetworks: true,
  });
}

async function claimDelivery(
  scope: NonNullable<SendOpsAlertInput["idempotencyScope"]>,
  dedupeKey: string,
): Promise<{ claimed: true; recordId: string } | { claimed: false; status: DeliveryStatus }> {
  const config = getIdempotencyStoreConfig();
  const insertUrl = new URL(config.tableUrl);
  insertUrl.searchParams.set("on_conflict", "channel,week,report_type");

  const inserted = await postgrestRequest<unknown>(
    config,
    insertUrl,
    "POST",
    {
      channel: scope.channel,
      week: scope.week,
      report_type: scope.reportType,
      dedupe_key: dedupeKey,
      status: "pending",
    },
    0,
  );

  const insertedRows = Array.isArray(inserted.data) ? (inserted.data as IdempotencyRow[]) : [];
  const insertedRow = insertedRows[0];
  if (insertedRow?.id) {
    return { claimed: true, recordId: insertedRow.id };
  }

  const lookupUrl = new URL(config.tableUrl);
  lookupUrl.searchParams.set("select", "id,status");
  lookupUrl.searchParams.set("channel", `eq.${scope.channel}`);
  lookupUrl.searchParams.set("week", `eq.${scope.week}`);
  lookupUrl.searchParams.set("report_type", `eq.${scope.reportType}`);

  const existing = await postgrestRequest<unknown>(config, lookupUrl, "GET", undefined, 1);
  const existingRows = Array.isArray(existing.data) ? (existing.data as IdempotencyRow[]) : [];
  const existingRow = existingRows[0];

  if (!existingRow?.id || !existingRow.status) {
    throw new Error("PostgreSQL did not confirm whether the alert idempotency key already exists.");
  }

  return { claimed: false, status: existingRow.status };
}

async function updateDeliveryStatus(
  recordId: string,
  status: DeliveryStatus,
  slackStatus?: number,
  error?: string,
): Promise<void> {
  const config = getIdempotencyStoreConfig();
  const updateUrl = new URL(config.tableUrl);
  updateUrl.searchParams.set("id", `eq.${recordId}`);

  await postgrestRequest(
    config,
    updateUrl,
    "PATCH",
    {
      status,
      slack_status: slackStatus ?? null,
      error: error?.slice(0, 500) ?? null,
      updated_at: new Date().toISOString(),
      sent_at: status === "sent" ? new Date().toISOString() : null,
    },
    1,
  );
}

export function buildSlackPayload(input: SendOpsAlertInput, timestamp: string) {
  const badge = SEVERITY_BADGE[input.severity];
  const headerText = `[${badge}] ${input.title}`.slice(0, 150);

  const blocks: Array<Record<string, unknown>> = [
    {
      type: "header",
      text: {
        type: "plain_text",
        text: headerText,
        emoji: false,
      },
    },
    {
      type: "section",
      text: {
        type: "mrkdwn",
        text: input.message.slice(0, 2900),
      },
    },
  ];

  if (input.metrics && Object.keys(input.metrics).length > 0) {
    const fields = Object.entries(input.metrics)
      .slice(0, 10)
      .map(([k, v]) => ({
        type: "mrkdwn",
        text: `*${k}:*\n\`${String(v)}\``,
      }));

    blocks.push({
      type: "section",
      fields,
    });
  }

  if (input.actionUrl) {
    blocks.push({
      type: "section",
      text: {
        type: "mrkdwn",
        text: `<${input.actionUrl}|Open Runbook / Dashboard>`,
      },
    });
  }

  const contextParts = [
    `*Service:* ${input.service}`,
    `*Env:* ${input.environment}`,
    `*UTC:* ${timestamp}`,
  ];
  if (input.dedupeKey) {
    contextParts.push(`*Key:* \`${input.dedupeKey}\``);
  }

  blocks.push({
    type: "context",
    elements: [
      {
        type: "mrkdwn",
        text: contextParts.join("  |  "),
      },
    ],
  });

  return {
    text: `${headerText} — ${input.service} (${input.environment})`,
    blocks,
  };
}

export async function runSendOpsAlert(input: SendOpsAlertInput) {
  const timestamp = new Date().toISOString();
  // The scope, not a caller-supplied string, determines the durable idempotency key.
  const dedupeKey = input.idempotencyScope
    ? buildDedupeKey(input.idempotencyScope)
    : input.dedupeKey;
  const payloadInput = dedupeKey ? { ...input, dedupeKey } : input;
  const payload = buildSlackPayload(payloadInput, timestamp);

  if (input.dryRun) {
    return {
      ok: true,
      dryRun: true,
      webhookEnvVar: input.webhookEnvVar,
      idempotencyScope: input.idempotencyScope ?? null,
      dedupeKey: dedupeKey ?? null,
      payload,
    };
  }

  let webhookUrl: string;
  try {
    webhookUrl = resolveEnvSecret(input.webhookEnvVar);
    const parsedWebhookUrl = new URL(webhookUrl);
    if (parsedWebhookUrl.protocol !== "https:") {
      throw new Error("Slack Incoming Webhook URL must use HTTPS.");
    }
  } catch (err) {
    return {
      ok: false,
      delivered: false,
      error: err instanceof Error ? err.message : "Slack webhook is not configured.",
    };
  }

  let idempotencyRecordId: string | undefined;
  if (input.idempotencyScope) {
    if (!dedupeKey) {
      return { ok: false, delivered: false, error: "Could not create a deduplication key." };
    }

    try {
      const claim = await claimDelivery(input.idempotencyScope, dedupeKey);
      if (!claim.claimed) {
        return {
          ok: true,
          delivered: false,
          deduplicated: true,
          existingStatus: claim.status,
          dedupeKey,
          message:
            "An alert record already exists for this channel, week, and report type. No Slack POST was sent.",
        };
      }
      idempotencyRecordId = claim.recordId;
    } catch (err) {
      return {
        ok: false,
        delivered: false,
        dedupeKey,
        error:
          err instanceof Error
            ? `Could not reserve the alert in PostgreSQL. No Slack message was sent. ${err.message}`
            : "Could not reserve the alert in PostgreSQL. No Slack message was sent.",
      };
    }
  }

  try {
    const res = await fetchWithRetry(webhookUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "User-Agent": "mcp-ops-toolkit/1.0.0",
      },
      body: JSON.stringify(payload),
      timeoutMs: 10_000,
      // A Slack webhook POST is not safely retryable after an ambiguous network result.
      maxRetries: input.idempotencyScope ? 0 : 3,
    });

    if (idempotencyRecordId) {
      try {
        await updateDeliveryStatus(idempotencyRecordId, "sent", res.status);
      } catch {
        return {
          ok: true,
          delivered: true,
          status: res.status,
          attempts: res.attempts,
          durationMs: res.durationMs,
          dedupeKey,
          idempotencyStatus: "pending",
          warning:
            "Slack accepted the alert, but PostgreSQL could not be updated. The pending row blocks duplicate sends; verify the Slack channel before any manual retry.",
        };
      }
    }

    return {
      ok: true,
      delivered: true,
      status: res.status,
      attempts: res.attempts,
      durationMs: res.durationMs,
      severity: input.severity,
      service: input.service,
      timestamp,
      dedupeKey: dedupeKey ?? null,
      idempotencyStatus: idempotencyRecordId ? "sent" : "not_enabled",
    };
  } catch (err) {
    const status = err instanceof HttpClientError ? err.status : undefined;
    const deliveryStatus: DeliveryStatus =
      status !== undefined && status >= 400 && status < 500 ? "failed" : "uncertain";

    let persistenceWarning: string | undefined;
    if (idempotencyRecordId) {
      try {
        await updateDeliveryStatus(
          idempotencyRecordId,
          deliveryStatus,
          status,
          err instanceof Error ? err.message : "Slack delivery result is unknown.",
        );
      } catch {
        persistenceWarning =
          "PostgreSQL could not be updated. The row remains pending and blocks automatic duplicate sends. Inspect Slack before manual recovery.";
      }
    }

    const error =
      err instanceof HttpClientError
        ? err.message
        : err instanceof Error
          ? err.message
          : "Failed to dispatch ops alert.";

    return {
      ok: false,
      delivered: false,
      status: status ?? null,
      attempts: err instanceof HttpClientError ? err.attempts : 1,
      retryable: err instanceof HttpClientError ? err.retryable : false,
      deliveryStatus: idempotencyRecordId ? deliveryStatus : "not_tracked",
      dedupeKey: dedupeKey ?? null,
      error,
      ...(persistenceWarning ? { persistenceWarning } : {}),
      ...(err instanceof HttpClientError
        ? { responsePreview: err.responsePreview ?? null }
        : {}),
    };
  }
}
