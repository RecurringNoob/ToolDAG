import "dotenv/config";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { resolvePlan, removeCycles, graphStats, type Plan } from "./graph.ts";
import type { ChatClient } from "./infer.ts";
import { buildEdges } from "./pipeline.ts";
import { renderGraphHTML, VIS_NETWORK_SRC } from "./render.ts";
import { stripTools } from "./strip.ts";
import type { Edge, RawTool, ToolInfo } from "./types.ts";
import { indexTools, validateEdges } from "./validate.ts";

const DEFAULT_TOOLKITS = "googlesuper,github";
const DEFAULT_MODEL = "meta-llama/llama-3.1-70b-instruct";

const USAGE = `ToolDAG: infer and visualize prerequisite relationships between API tools.

Usage:
  bun run src/index.ts build [options]    Fetch tools, infer edges, write the graph
  bun run src/index.ts render [options]   Rebuild graph.html from saved data (offline)
  bun run src/index.ts validate [options] Re-check saved edges against saved tools
  bun run src/index.ts plan <TOOL> [options]
                                          Show what must happen before TOOL can run

Options:
  --out <dir>          Output directory (default: out)
  --toolkits <a,b>     build: Composio toolkit slugs (default: ${DEFAULT_TOOLKITS})
  --limit <n>          build: max tools fetched per toolkit (default: 1000)
  --from-tools <file>  build: reuse a saved tools.json instead of fetching
  --no-llm             build: schema matching only, no model calls
  --model <id>         build: OpenRouter model (default: ${DEFAULT_MODEL}, or TOOLDAG_MODEL)
  --batch-size <n>     build: consumer tools per model request (default: 15)
  --vis-src <url>      render/build: where to load vis-network from
  --json               plan: print JSON instead of text
`;

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    out: { type: "string", default: "out" },
    toolkits: { type: "string", default: DEFAULT_TOOLKITS },
    limit: { type: "string", default: "1000" },
    "from-tools": { type: "string" },
    "no-llm": { type: "boolean", default: false },
    model: { type: "string" },
    "batch-size": { type: "string", default: "15" },
    "vis-src": { type: "string" },
    json: { type: "boolean", default: false },
    help: { type: "boolean", short: "h", default: false },
  },
});

const paths = (dir: string) => ({
  tools: join(dir, "tools.json"),
  edges: join(dir, "edges.json"),
  dropped: join(dir, "dropped.json"),
  html: join(dir, "graph.html"),
});

const readJson = async <T>(file: string): Promise<T> => {
  try {
    return JSON.parse(await readFile(file, "utf8")) as T;
  } catch (error) {
    throw new Error(`could not read ${file}: ${(error as Error).message}. Run \`build\` first.`);
  }
};

const writeJson = (file: string, value: unknown) => writeFile(file, JSON.stringify(value, null, 2) + "\n", "utf8");

async function fetchTools(toolkits: string[], limit: number): Promise<ToolInfo[]> {
  if (!process.env.COMPOSIO_API_KEY) throw new Error("COMPOSIO_API_KEY is not set (put it in .env or pass --from-tools)");
  const { Composio } = await import("@composio/core");
  const composio = new Composio();

  const raw: RawTool[] = [];
  for (const toolkit of toolkits) {
    const batch = await composio.tools.getRawComposioTools({ toolkits: [toolkit], limit });
    console.log(`fetched ${batch.length} tools from ${toolkit}`);
    if (batch.length >= limit) console.warn(`  warning: hit --limit ${limit}; ${toolkit} may have more tools. Raise --limit.`);
    raw.push(...batch);
  }
  return stripTools(raw);
}

async function build() {
  const out = values.out!;
  const toolkits = values.toolkits!.split(",").map((s) => s.trim()).filter(Boolean);
  await mkdir(out, { recursive: true });
  const file = paths(out);

  const tools = values["from-tools"]
    ? await readJson<ToolInfo[]>(values["from-tools"])
    : await fetchTools(toolkits, Number(values.limit));
  await writeJson(file.tools, tools);
  const withSchema = tools.filter((t) => Object.keys(t.required).length || t.outputs.length).length;
  console.log(`${tools.length} tools (${withSchema} with usable schemas)`);
  if (tools.length && withSchema === 0) console.warn("warning: no tool has schema data; results will rely on descriptions alone");

  let client: ChatClient | undefined;
  const model = values.model ?? process.env.TOOLDAG_MODEL ?? DEFAULT_MODEL;
  if (!values["no-llm"]) {
    if (!process.env.OPENROUTER_API_KEY) throw new Error("OPENROUTER_API_KEY is not set (or pass --no-llm)");
    const { default: OpenAI } = await import("openai");
    client = new OpenAI({ baseURL: "https://openrouter.ai/api/v1", apiKey: process.env.OPENROUTER_API_KEY }) as unknown as ChatClient;
    console.log(`inferring edges with ${model}`);
  }

  const result = await buildEdges({
    tools,
    client,
    model,
    batchSize: Number(values["batch-size"]),
    onProgress: (done, total) => console.log(`  batch ${done}/${total}`),
  });

  await writeJson(file.edges, result.edges);
  await writeJson(file.dropped, result.dropped);
  await writeFile(file.html, renderGraphHTML(result.edges, tools, { visSrc: values["vis-src"] }), "utf8");

  const { stats } = result;
  console.log(
    `\n${stats.edges} edges across ${stats.toolsInGraph}/${stats.tools} tools (longest chain: ${stats.longestChain}); ` +
      `schema ${stats.byEvidence.schema}, llm ${stats.byEvidence.llm}, both ${stats.byEvidence.both}`,
  );
  if (result.dropped.length) console.log(`dropped ${result.dropped.length} invalid edges (see ${file.dropped})`);
  if (result.failedBatches) console.warn(`${result.failedBatches} model batches failed and were skipped`);
  console.log(`wrote ${file.html}`);
}

async function render() {
  const file = paths(values.out!);
  const [tools, edges] = await Promise.all([readJson<ToolInfo[]>(file.tools), readJson<Edge[]>(file.edges)]);
  await writeFile(file.html, renderGraphHTML(edges, tools, { visSrc: values["vis-src"] ?? VIS_NETWORK_SRC }), "utf8");
  console.log(`wrote ${file.html}`);
}

async function validate() {
  const file = paths(values.out!);
  const [tools, edges] = await Promise.all([readJson<ToolInfo[]>(file.tools), readJson<Edge[]>(file.edges)]);
  const checked = validateEdges(edges, tools);
  const acyclic = removeCycles(checked.edges);
  const problems = checked.dropped.length + acyclic.removed.length;

  for (const d of checked.dropped) console.log(`${d.reason}: ${JSON.stringify(d.edge)}`);
  for (const e of acyclic.removed) console.log(`creates_cycle: ${e.sourceTool} -> ${e.targetTool} (${e.parameter})`);
  const stats = graphStats(acyclic.edges, tools);
  console.log(`${edges.length} edges checked, ${problems} problems; ${stats.toolsInGraph}/${stats.tools} tools covered`);
  if (problems) process.exitCode = 1;
}

function formatPlan(plan: Plan): string {
  const lines = [`Plan for ${plan.target} (${plan.steps.length} step${plan.steps.length === 1 ? "" : "s"})`, ""];
  plan.steps.forEach((step, i) => {
    lines.push(`${i + 1}. ${step.tool}${step.name !== step.tool ? `  (${step.name})` : ""}`);
    const fromTools = step.bindings.filter((b) => b.source !== "user");
    const fromUser = step.bindings.filter((b) => b.source === "user").map((b) => b.parameter);
    for (const b of fromTools) {
      const alt = b.alternatives.length ? `   [or: ${b.alternatives.join(", ")}]` : "";
      lines.push(`     ${b.parameter} <- ${b.source}${alt}`);
    }
    if (fromUser.length) lines.push(`     ask user: ${fromUser.join(", ")}`);
  });
  return lines.join("\n");
}

async function plan() {
  const ref = positionals[1];
  if (!ref) throw new Error("usage: plan <TOOL_SLUG>");
  const file = paths(values.out!);
  const [tools, edges] = await Promise.all([readJson<ToolInfo[]>(file.tools), readJson<Edge[]>(file.edges)]);
  const tool = indexTools(tools).resolve(ref);
  if (!tool) throw new Error(`unknown tool: ${ref}`);
  const result = resolvePlan(edges, tools, tool.slug);
  console.log(values.json ? JSON.stringify(result, null, 2) : formatPlan(result));
}

const commands: Record<string, () => Promise<void>> = { build, render, validate, plan };
const command = positionals[0];

if (values.help || !command || !commands[command]) {
  console.log(USAGE);
  process.exitCode = command && !values.help ? 1 : 0;
} else {
  commands[command]().catch((error: Error) => {
    console.error(`error: ${error.message}`);
    process.exitCode = 1;
  });
}
