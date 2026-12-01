import { z } from "zod";
import { getGoogleSheetsAccessToken } from "../lib/google-auth.js";
import { HttpClientError, fetchWithRetry } from "../lib/http.js";
import { calculateWeeklyMargins } from "../lib/margin-calculator.js";

export const getWeeklyMarginSchema = z.object({
  week: z
    .string()
    .regex(/^\d{4}-W(?:0[1-9]|[1-4]\d|5[0-3])$/)
    .describe("ISO week to inspect, for example 2026-W48."),
  thresholdPct: z
    .number()
    .min(0)
    .max(100)
    .default(25)
    .describe("Minimum gross margin percentage. The default is 25, not 0.25."),
  spreadsheetId: z
    .string()
    .min(1)
    .optional()
    .describe("Optional Google Spreadsheet ID. Falls back to GOOGLE_SHEETS_DEFAULT_ID."),
  sheetRange: z
    .string()
    .min(1)
    .max(200)
    .default("Margenes_demo!A1:D8")
    .describe("Google Sheets A1 range containing week, account, revenue, and cost columns."),
});

export type GetWeeklyMarginInput = z.infer<typeof getWeeklyMarginSchema>;

export async function runGetWeeklyMargin(input: GetWeeklyMarginInput) {
  const spreadsheetId =
    input.spreadsheetId ?? process.env.GOOGLE_SHEETS_DEFAULT_ID?.trim();

  if (!spreadsheetId) {
    return {
      ok: false,
      error:
        "Missing spreadsheet ID. Pass spreadsheetId or configure GOOGLE_SHEETS_DEFAULT_ID.",
    };
  }

  try {
    const accessToken = await getGoogleSheetsAccessToken();
    const encodedRange = encodeURIComponent(input.sheetRange);
    const url = new URL(
      `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(
        spreadsheetId,
      )}/values/${encodedRange}`,
    );
    url.searchParams.set("majorDimension", "ROWS");
    url.searchParams.set("valueRenderOption", "UNFORMATTED_VALUE");

    const response = await fetchWithRetry<{
      range?: string;
      values?: unknown[][];
    }>(url.toString(), {
      method: "GET",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: "application/json",
        "User-Agent": "mcp-ops-toolkit/1.0.0",
      },
      timeoutMs: 12_000,
      maxRetries: 2,
    });

    const accounts = calculateWeeklyMargins(
      response.data?.values ?? [],
      input.week,
      input.thresholdPct,
    );

    return {
      ok: true,
      week: input.week,
      thresholdPct: input.thresholdPct,
      totalAccounts: accounts.length,
      belowTarget: accounts.filter((account) => account.status === "Bajo la meta"),
      accounts,
      source: {
        range: response.data?.range ?? input.sheetRange,
        dataClassification: "fictitious_demo_data",
      },
      note:
        accounts.length === 0
          ? "No rows matched the requested ISO week."
          : "Margins are calculated from gross profit divided by revenue. A 25% margin meets a 25% target exactly.",
    };
  } catch (err) {
    if (err instanceof HttpClientError) {
      return {
        ok: false,
        week: input.week,
        status: err.status ?? null,
        attempts: err.attempts,
        retryable: err.retryable,
        error: err.message,
        responsePreview: err.responsePreview ?? null,
      };
    }

    return {
      ok: false,
      week: input.week,
      error: err instanceof Error ? err.message : "Failed to read weekly margins.",
    };
  }
}
