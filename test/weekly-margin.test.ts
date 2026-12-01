import assert from "node:assert/strict";
import test from "node:test";
import { calculateWeeklyMargins } from "../src/lib/margin-calculator.js";

const demoRows: unknown[][] = [
  ["Semana ISO", "Cuenta", "Ingresos (MXN)", "Costo de ventas (MXN)"],
  ["2026-W48", "Norte", 120000, 84000],
  ["2026-W48", "Centro", 100000, 78000],
  ["2026-W48", "Este", 60000, 45000],
  ["2026-W48", "Sur", 0, 0],
  ["2026-W48", "Oeste", 40000, ""],
  ["2026-W47", "Norte", 100000, 68000],
];

test("calculates margins and identifies the account below the 25% target", () => {
  const result = calculateWeeklyMargins(demoRows, "2026-W48", 25);

  assert.equal(result.length, 5);
  assert.equal(result.find((row) => row.account === "Norte")?.grossMarginPct, 30);
  assert.equal(result.find((row) => row.account === "Norte")?.status, "Cumple");
  assert.equal(result.find((row) => row.account === "Centro")?.grossMarginPct, 22);
  assert.equal(result.find((row) => row.account === "Centro")?.status, "Bajo la meta");
});

test("treats a margin exactly at the target as meeting the target", () => {
  const result = calculateWeeklyMargins(demoRows, "2026-W48", 25);
  const este = result.find((row) => row.account === "Este");

  assert.equal(este?.grossMarginPct, 25);
  assert.equal(este?.status, "Cumple");
});

test("keeps zero sales and missing cost as different states", () => {
  const result = calculateWeeklyMargins(demoRows, "2026-W48", 25);
  const sur = result.find((row) => row.account === "Sur");
  const oeste = result.find((row) => row.account === "Oeste");

  assert.equal(sur?.status, "Sin ventas");
  assert.equal(sur?.grossMarginPct, null);
  assert.equal(oeste?.status, "Falta costo");
  assert.equal(oeste?.grossMarginPct, null);
});

test("filters out rows from other ISO weeks", () => {
  const result = calculateWeeklyMargins(demoRows, "2026-W47", 25);

  assert.equal(result.length, 1);
  assert.equal(result[0]?.account, "Norte");
  assert.equal(result[0]?.grossMarginPct, 32);
});

test("returns an empty result when the requested week is absent", () => {
  assert.deepEqual(calculateWeeklyMargins(demoRows, "2026-W49", 25), []);
});

test("rejects thresholds outside the percentage range", () => {
  assert.throws(
    () => calculateWeeklyMargins(demoRows, "2026-W48", 125),
    /thresholdPct must be between 0 and 100/,
  );
});
