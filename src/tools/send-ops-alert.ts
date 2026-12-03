import { z } from "zod";
import { fetchWithRetry, HttpClientError, resolveEnvSecret } from "../lib/http.js";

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
    .record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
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
    .describe("Optional deduplication/correlation key shown in the alert footer."),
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

const ALLOWED_SLACK_HOSTS = new Set(["hooks.slack.com", "hooks.slack-gov.com"]);

export function assertSlackWebhookUrl(webhookUrl: string): void {
  if (
    process.env.ALLOW_PRIVATE_NETWORKS === "true" ||
    process.env.ALLOW_CUSTOM_SLACK_WEBHOOK_HOSTS === "true"
  ) {
    return;
  }
  let parsed: URL;
  try {
    parsed = new URL(webhookUrl);
  } catch {
    throw new Error("Invalid Slack webhook URL.");
  }
  if (parsed.protocol !== "https:" || !ALLOWED_SLACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new Error(
      `Slack webhook host "${parsed.hostname}" is not allowed. Expected hooks.slack.com (or set ALLOW_CUSTOM_SLACK_WEBHOOK_HOSTS=true).`,
    );
  }
}

export async function runSendOpsAlert(input: SendOpsAlertInput) {
  const timestamp = new Date().toISOString();
  const payload = buildSlackPayload(input, timestamp);

  if (input.dryRun) {
    return {
      ok: true,
      dryRun: true,
      webhookEnvVar: input.webhookEnvVar,
      payload,
    };
  }

  try {
    const webhookUrl = resolveEnvSecret(input.webhookEnvVar, {
      allowlistEnvVar: "ALLOWED_WEBHOOK_ENV_VARS",
    });
    assertSlackWebhookUrl(webhookUrl);
    const res = await fetchWithRetry(webhookUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "User-Agent": "mcp-ops-toolkit/1.0.0",
      },
      body: JSON.stringify(payload),
      timeoutMs: 10_000,
      maxRetries: 3,
    });

    return {
      ok: true,
      delivered: true,
      status: res.status,
      attempts: res.attempts,
      durationMs: res.durationMs,
      severity: input.severity,
      service: input.service,
      timestamp,
    };
  } catch (err) {
    if (err instanceof HttpClientError) {
      return {
        ok: false,
        delivered: false,
        status: err.status ?? null,
        attempts: err.attempts,
        retryable: err.retryable,
        error: err.message,
        responsePreview: err.responsePreview ?? null,
      };
    }
    return {
      ok: false,
      delivered: false,
      error: err instanceof Error ? err.message : "Failed to dispatch ops alert.",
    };
  }
}
