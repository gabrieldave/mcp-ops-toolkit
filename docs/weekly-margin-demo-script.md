# Weekly Margin Demo — Eightx / BairesDev

## Scenario

The finance analyst asks the operations agent:

> Which account fell below the 25% gross-margin target in week 48 of 2026? Publish the result to the test Slack channel.

The demonstration data is fictional. The Google Sheets API connection is real.

## Demo sequence

1. Open the Google Sheet tab named `Margenes_demo`. Show columns A–D and the five accounts for `2026-W48`.
2. In Claude, Cursor, or another MCP client, ask: `Review weekly margins for 2026-W48. Use a 25% target.`
3. Show the MCP call to `get_weekly_margin` with `week: "2026-W48"` and `thresholdPct: 25`.
4. Show the returned source range and account results:
   - Norte: 30%, Cumple.
   - Centro: 22%, Bajo la meta.
   - Este: 25%, Cumple.
   - Sur: Sin ventas.
   - Oeste: Falta costo.
5. Ask the agent to publish the exception to the test Slack channel.
6. Show the MCP call to `send_ops_alert` with the idempotency scope:
   `{ channel: "ops-demo", week: "2026-W48", reportType: "weekly-margin" }`.
7. Show the Slack message. It must identify Centro at 22%, the 25% target, and the three-percentage-point gap. It must include the dedupe key.
8. Repeat the same request after restarting the MCP container. The second call must report the existing delivery state and must not post another Slack message.
9. Show the corresponding row in PostgreSQL with the unique channel/week/report type and status `sent`.

## Acceptance evidence

Capture these items in the README or demo notes:

- The original user question.
- Both MCP tool calls and their arguments.
- The source rows in Google Sheets.
- The returned calculations.
- The single Slack message.
- The PostgreSQL idempotency row.
- `GET /api/health` returning HTTP 200.
- The MCP client connecting to `/mcp` with a Bearer token.
- The test results from `npm run typecheck` and `npm test`.

Never present the sample MXN figures as real company financial information.
