import Anthropic from "@anthropic-ai/sdk";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const requiredEnv = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_MODEL",
  "MCP_SERVER_URL",
  "MCP_HTTP_AUTH_TOKEN",
];

for (const name of requiredEnv) {
  if (!process.env[name]) throw new Error(`Missing environment variable: ${name}`);
}

const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
const mcp = new Client({ name: "weekly-margin-anthropic-demo", version: "1.0.0" });
const transport = new StreamableHTTPClientTransport(
  new URL(process.env.MCP_SERVER_URL),
  {
    requestInit: {
      headers: {
        Authorization: `Bearer ${process.env.MCP_HTTP_AUTH_TOKEN}`,
      },
    },
  },
);

let latestMarginResult = null;

function readToolJson(result) {
  const text = result.content
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("\n");

  try {
    return { value: JSON.parse(text), text };
  } catch {
    return { value: null, text };
  }
}

async function main() {
  await mcp.connect(transport);

  const { tools: mcpTools } = await mcp.listTools();
  const anthropicTools = mcpTools.map((tool) => ({
    name: tool.name,
    description: tool.description ?? "",
    input_schema: tool.inputSchema,
  }));

  const messages = [
    {
      role: "user",
      content:
        "Act as the finance operations analyst. Review gross margins for ISO week 2026-W48 against a 25% target. Identify every account below target. Distinguish zero sales and missing costs from calculated margins. If at least one account is below target, publish one warning to the ops-demo Slack channel. Use the durable idempotency scope for channel ops-demo, week 2026-W48, report type weekly-margin. Do not send if the source data cannot be read.",
    },
  ];

  let response = await anthropic.messages.create({
    model: process.env.ANTHROPIC_MODEL,
    max_tokens: 2500,
    tools: anthropicTools,
    messages,
  });

  const finalText = [];
  const maxToolTurns = 8;
  let exhaustedToolTurns = true;

  for (let turn = 0; turn < maxToolTurns; turn += 1) {
    const toolUses = response.content.filter((block) => block.type === "tool_use");

    if (toolUses.length === 0) {
      for (const block of response.content) {
        if (block.type === "text") finalText.push(block.text);
      }
      exhaustedToolTurns = false;
      break;
    }

    for (const block of response.content) {
      if (block.type === "text") finalText.push(block.text);
    }

    const toolResults = [];

    for (const toolUse of toolUses) {
      let resultText = "";
      let isError = false;

      if (toolUse.name === "send_ops_alert") {
        const scope = toolUse.input?.idempotencyScope;
        if (!latestMarginResult?.ok) {
          resultText = "Blocked: get_weekly_margin must succeed before a Slack alert.";
          isError = true;
        } else if (!Array.isArray(latestMarginResult.belowTarget) || latestMarginResult.belowTarget.length === 0) {
          resultText = "Blocked: no below-target accounts were returned. No Slack message was sent.";
          isError = true;
        } else if (process.env.ALLOW_SLACK_SEND !== "true") {
          resultText = "Blocked: set ALLOW_SLACK_SEND=true in this client process to permit the test-channel Slack send.";
          isError = true;
        } else if (
          scope?.channel !== "ops-demo" ||
          scope?.week !== latestMarginResult.week ||
          scope?.reportType !== "weekly-margin"
        ) {
          resultText = "Blocked: idempotencyScope must match ops-demo, the returned ISO week, and weekly-margin.";
          isError = true;
        }
      }

      if (!isError) {
        const result = await mcp.callTool({
          name: toolUse.name,
          arguments: toolUse.input ?? {},
        });

        const parsed = readToolJson(result);
        resultText = parsed.text;

        if (toolUse.name === "get_weekly_margin") {
          latestMarginResult = parsed.value;
        }

        isError = result.isError === true;
      }

      toolResults.push({
        type: "tool_result",
        tool_use_id: toolUse.id,
        content: resultText,
        ...(isError ? { is_error: true } : {}),
      });
    }

    messages.push({
      role: "assistant",
      content: response.content,
    });
    messages.push({
      role: "user",
      content: toolResults,
    });

    response = await anthropic.messages.create({
      model: process.env.ANTHROPIC_MODEL,
      max_tokens: 2500,
      tools: anthropicTools,
      messages,
    });
  }

  if (exhaustedToolTurns) {
    for (const block of response.content) {
      if (block.type === "text") finalText.push(block.text);
    }
    finalText.push(`Stopped after ${maxToolTurns} tool-use rounds.`);
  }

  process.stdout.write(`${finalText.join("\n")}\n`);
}

main()
  .catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await mcp.close().catch(() => undefined);
  });
