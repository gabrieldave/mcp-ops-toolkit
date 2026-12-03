import { z } from "zod";
import { getGoogleSheetsAccessToken } from "../lib/google-auth.js";
import { fetchWithRetry, HttpClientError } from "../lib/http.js";

export const appendStructuredSheetRowSchema = z.object({
  destination: z
    .enum(["google_sheets", "webhook"])
    .default("webhook")
    .describe("Target sink: 'google_sheets' (Google Sheets API v4) or 'webhook' (n8n / Make / REST)."),
  recordType: z
    .enum(["call_transcript", "financial_report", "ad_metrics", "ops_log", "lead_enrichment", "custom"])
    .default("ops_log")
    .describe("Normalized record category for downstream filtering and BI dashboards."),
  source: z
    .string()
    .min(1)
    .max(120)
    .describe("Origin system or pipeline name (e.g., 'deepgram-call', 'stripe-pnl', 'meta-ads')."),
  timestamp: z
    .string()
    .datetime()
    .optional()
    .describe("ISO-8601 UTC timestamp. Defaults to current server time."),
  summary: z
    .string()
    .min(1)
    .max(4000)
    .describe("Concise human-readable summary of the call transcript, report, or event."),
  metrics: z
    .record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()]))
    .default({})
    .describe("Validated scalar key-value metrics (e.g., { revenueUsd: 12450, grossMarginPct: 68.4 })."),
  tags: z
    .array(z.string().min(1).max(64))
    .max(20)
    .default([])
    .describe("Structured labels for segmentation (e.g., ['q4', 'enterprise', 'margin-alert'])."),
  metadata: z
    .record(z.string(), z.unknown())
    .default({})
    .describe("Additional structured JSON context (call ID, account ID, owner, etc.)."),
  spreadsheetId: z
    .string()
    .min(1)
    .optional()
    .describe("Google Spreadsheet ID (required for destination='google_sheets' unless GOOGLE_SHEETS_DEFAULT_ID is set)."),
  sheetRange: z
    .string()
    .min(1)
    .default("Sheet1!A:G")
    .describe("A1 notation range for Google Sheets append (default: 'Sheet1!A:G')."),
  webhookUrl: z
    .string()
    .url()
    .optional()
    .describe("Target HTTPS webhook URL (falls back to OPS_SHEET_WEBHOOK_URL env var)."),
  idempotencyKey: z
    .string()
    .max(128)
    .optional()
    .describe("Optional idempotency key forwarded as X-Idempotency-Key header in webhook mode."),
  dryRun: z
    .boolean()
    .default(false)
    .describe("When true, validates schema and returns the formatted row/payload without writing externally."),
});

export type AppendStructuredSheetRowInput = z.infer<typeof appendStructuredSheetRowSchema>;

export const ROW_COLUMNS = [
  "timestamp",
  "record_type",
  "source",
  "summary",
  "metrics_json",
  "tags",
  "metadata_json",
] as const;

export function sanitizeSpreadsheetCell(value: string): string {
  return /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
}

export async function runAppendStructuredSheetRow(input: AppendStructuredSheetRowInput) {
  const timestamp = input.timestamp ?? new Date().toISOString();

  const rowValues: string[] = [
    timestamp,
    input.recordType,
    input.source,
    input.summary,
    JSON.stringify(input.metrics),
    input.tags.join(", "),
    JSON.stringify(input.metadata),
  ];

  const normalizedRecord = {
    timestamp,
    recordType: input.recordType,
    source: input.source,
    summary: input.summary,
    metrics: input.metrics,
    tags: input.tags,
    metadata: input.metadata,
  };

  if (input.dryRun) {
    return {
      ok: true,
      dryRun: true,
      destination: input.destination,
      columns: ROW_COLUMNS,
      rowValues,
      record: normalizedRecord,
    };
  }

  try {
    if (input.destination === "google_sheets") {
      const spreadsheetId = input.spreadsheetId ?? process.env.GOOGLE_SHEETS_DEFAULT_ID?.trim();
      if (!spreadsheetId) {
        return {
          ok: false,
          destination: "google_sheets",
          error: "Missing spreadsheetId (pass parameter or configure GOOGLE_SHEETS_DEFAULT_ID).",
        };
      }

      const accessToken = await getGoogleSheetsAccessToken();
      const encodedRange = encodeURIComponent(input.sheetRange);
      const url = `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(
        spreadsheetId,
      )}/values/${encodedRange}:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`;
      const safeSheetRow = rowValues.map(sanitizeSpreadsheetCell);

      const res = await fetchWithRetry<{
        spreadsheetId?: string;
        updates?: { updatedRange?: string; updatedRows?: number };
      }>(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          majorDimension: "ROWS",
          values: [safeSheetRow],
        }),
        timeoutMs: 12_000,
        maxRetries: 3,
      });

      return {
        ok: true,
        destination: "google_sheets",
        spreadsheetId: res.data?.spreadsheetId ?? spreadsheetId,
        updatedRange: res.data?.updates?.updatedRange ?? input.sheetRange,
        updatedRows: res.data?.updates?.updatedRows ?? 1,
        attempts: res.attempts,
        durationMs: res.durationMs,
      };
    }

    // Webhook sink mode (n8n, Make, Zapier, or internal REST ingest)
    const webhookUrl = input.webhookUrl ?? process.env.OPS_SHEET_WEBHOOK_URL?.trim();
    if (!webhookUrl) {
      return {
        ok: false,
        destination: "webhook",
        error: "Missing webhookUrl (pass parameter or configure OPS_SHEET_WEBHOOK_URL).",
      };
    }

    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      "User-Agent": "mcp-ops-toolkit/1.0.0",
    };

    const webhookSecret = process.env.OPS_SHEET_WEBHOOK_SECRET?.trim();
    if (webhookSecret) {
      headers["X-Webhook-Secret"] = webhookSecret;
    }
    if (input.idempotencyKey) {
      headers["X-Idempotency-Key"] = input.idempotencyKey;
    }

    const res = await fetchWithRetry(webhookUrl, {
      method: "POST",
      headers,
      body: JSON.stringify({
        columns: ROW_COLUMNS,
        row: rowValues,
        record: normalizedRecord,
      }),
      timeoutMs: 12_000,
      maxRetries: 3,
    });

    return {
      ok: true,
      destination: "webhook",
      status: res.status,
      attempts: res.attempts,
      durationMs: res.durationMs,
      response: res.data,
    };
  } catch (err) {
    if (err instanceof HttpClientError) {
      return {
        ok: false,
        destination: input.destination,
        status: err.status ?? null,
        attempts: err.attempts,
        retryable: err.retryable,
        error: err.message,
        responsePreview: err.responsePreview ?? null,
      };
    }
    return {
      ok: false,
      destination: input.destination,
      error: err instanceof Error ? err.message : "Failed to append structured row.",
    };
  }
}
