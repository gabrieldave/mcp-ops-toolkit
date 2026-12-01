export type WeeklyMarginStatus =
  | "Cumple"
  | "Bajo la meta"
  | "Sin ventas"
  | "Falta costo"
  | "Datos inválidos";

export interface WeeklyMarginAccount {
  week: string;
  account: string;
  revenueMXN: number | null;
  costOfSalesMXN: number | null;
  grossProfitMXN: number | null;
  grossMargin: number | null;
  grossMarginPct: number | null;
  status: WeeklyMarginStatus;
}

function parseNumericCell(value: unknown): number | null {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }

  if (typeof value !== "string" || value.trim() === "") {
    return null;
  }

  const normalized = value.trim().replace(/[$,\s]/g, "");
  const parsed = Number(normalized);
  return Number.isFinite(parsed) ? parsed : null;
}

function round2(value: number): number {
  return Number(value.toFixed(2));
}

/**
 * Converts rows from Margenes_demo!A1:D8 into validated weekly margin results.
 * Row 1 is the header. Revenue and cost values are MXN.
 */
export function calculateWeeklyMargins(
  rows: unknown[][],
  week: string,
  thresholdPct = 25,
): WeeklyMarginAccount[] {
  if (!Number.isFinite(thresholdPct) || thresholdPct < 0 || thresholdPct > 100) {
    throw new RangeError("thresholdPct must be between 0 and 100.");
  }

  const threshold = thresholdPct / 100;
  const results: WeeklyMarginAccount[] = [];

  for (const [index, row] of rows.entries()) {
    if (index === 0 || !Array.isArray(row)) continue;

    const rowWeek = String(row[0] ?? "").trim();
    if (rowWeek !== week) continue;

    const account = String(row[1] ?? "").trim();
    if (!account) continue;

    const revenue = parseNumericCell(row[2]);
    const cost = parseNumericCell(row[3]);

    if (revenue === null || revenue < 0 || (cost !== null && cost < 0)) {
      results.push({
        week,
        account,
        revenueMXN: revenue,
        costOfSalesMXN: cost,
        grossProfitMXN: null,
        grossMargin: null,
        grossMarginPct: null,
        status: "Datos inválidos",
      });
      continue;
    }

    if (revenue === 0) {
      results.push({
        week,
        account,
        revenueMXN: 0,
        costOfSalesMXN: cost,
        grossProfitMXN: cost === null ? null : round2(-cost),
        grossMargin: null,
        grossMarginPct: null,
        status: "Sin ventas",
      });
      continue;
    }

    if (cost === null) {
      results.push({
        week,
        account,
        revenueMXN: revenue,
        costOfSalesMXN: null,
        grossProfitMXN: null,
        grossMargin: null,
        grossMarginPct: null,
        status: "Falta costo",
      });
      continue;
    }

    const grossProfit = round2(revenue - cost);
    const grossMargin = grossProfit / revenue;
    const grossMarginPct = round2(grossMargin * 100);

    results.push({
      week,
      account,
      revenueMXN: revenue,
      costOfSalesMXN: cost,
      grossProfitMXN: grossProfit,
      grossMargin: round2(grossMargin),
      grossMarginPct,
      status: grossMargin >= threshold ? "Cumple" : "Bajo la meta",
    });
  }

  return results;
}
