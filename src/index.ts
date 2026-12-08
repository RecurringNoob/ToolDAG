import "dotenv/config";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { resolvePlan, removeCycles, graphStats, type Plan } from "./graph.ts";
import { connectGemini, DEFAULT_GEMINI_MODEL, type LlmClient } from "./llm.ts";
import { formatScore, makeSheet, scoreSheet, type LabelSheet } from "./evalset.ts";
import { loadSpec, openApiToRawTools } from "./openapi.ts";
import { buildEdges } from "./pipeline.ts";
import { renderGraphHTML, VIS_NETWORK_SRC } from "./render.ts";
import { stripTools } from "./strip.ts";
import type { Edge, RawTool, ToolInfo } from "./types.ts";
import { indexTools, validateEdges } from "./validate.ts";

const USAGE = `ToolDAG: infer and visualize prerequisite relationships between API tools.

Usage:
  bun run src/index.ts build [options]    Read tools, infer edges, write the graph
  bun run src/index.ts render [options]   Rebuild graph.html from saved data (offline)
  bun run src/index.ts validate [options] Re-check saved edges against saved tools
  bun run src/index.ts plan <TOOL> [options]
                                          Show what must happen before TOOL can run
  bun run src/index.ts eval init [options]
                                          Write a sample of inputs for you to label by hand
  bun run src/index.ts eval score <sheet.json>
                                          Compute precision and recall from a labelled sheet

Options:
  --out <dir>          Output directory (default: out)
  --openapi <spec>     build: OpenAPI 3 spec as [name=]path-or-URL (JSON or YAML). Repeat for several APIs.
  --include <regex>    build: keep only tools whose slug matches, e.g. '^(issues|pulls)/'
  --from-tools <file>  build: reuse a saved tools.json instead of reading specs
  --no-llm             build: schema matching only, no model calls
  --model <id>         build: Gemini model (default: ${DEFAULT_GEMINI_MODEL}, or TOOLDAG_MODEL)
  --batch-size <n>     build: consumer tools per model request (default: 15)
  --vis-src <url>      render/build: where to load vis-network from
  --json               plan/eval score: print JSON instead of text
  --sample <n>         eval init: how many inputs to put in the sheet (default: 50)
  --seed <n>           eval init: random seed, so the same sample can be redrawn (default: 1)
  --sheet <file>       eval init: where to write the sheet (default: <out>/labels.json)
`;

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    out: { type: "string", default: "out" },
    openapi: { type: "string", multiple: true },
    include: { type: "string" },
    "from-tools": { type: "string" },
    "no-llm": { type: "boolean", default: false },
    model: { type: "string" },
    "batch-size": { type: "string", default: "15" },
    "vis-src": { type: "string" },
    json: { type: "boolean", default: false },
    sample: { type: "string", default: "50" },
    seed: { type: "string", default: "1" },
    sheet: { type: "string" },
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

const slugify = (text: string | undefined): string => (text ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");

/** Split `github=./api.json` into a name and a location. Windows paths and URLs contain no `name=` prefix. */
function splitSource(source: string): { name?: string; location: string } {
  const match = /^([A-Za-z][\w-]*)=(.+)$/.exec(source);
  return match ? { name: match[1]!, location: match[2]! } : { location: source };
}

async function toolsFromSpecs(sources: string[], include: RegExp | undefined): Promise<ToolInfo[]> {
  const raw: RawTool[] = [];
  const used = new Set<string>();
  for (const source of sources) {
    const { name, location } = splitSource(source);
    const spec = await loadSpec(location);
    const stem = (location.split(/[\\/]/).pop() ?? "").replace(/\.[^.]+$/, "");
    const base = name ?? (slugify(spec.info?.title) || slugify(stem) || "api");
    let toolkit = base;
    for (let n = 2; used.has(toolkit); n++) toolkit = `${base}-${n}`;
    used.add(toolkit);

    const converted = openApiToRawTools(spec, toolkit);
    console.log(`${toolkit}: ${converted.length} operations from ${location}`);
    raw.push(...converted);
  }
  const tools = stripTools(raw);
  return include ? tools.filter((t) => include.test(t.slug)) : tools;
}

async function build() {
  const out = values.out!;
  const specs = values.openapi ?? [];
  if (!values["from-tools"] && specs.length === 0) {
    throw new Error("nothing to build from: pass --openapi <spec> (repeatable) or --from-tools <tools.json>");
  }
  let include: RegExp | undefined;
  try {
    include = values.include ? new RegExp(values.include) : undefined;
  } catch (error) {
    throw new Error(`invalid --include pattern: ${(error as Error).message}`);
  }
  await mkdir(out, { recursive: true });
  const file = paths(out);

  const tools = values["from-tools"]
    ? await readJson<ToolInfo[]>(values["from-tools"]).then((saved) => (include ? saved.filter((t) => include.test(t.slug)) : saved))
    : await toolsFromSpecs(specs, include);
  if (tools.length === 0) throw new Error("no tools to analyse" + (include ? ` (--include ${include} matched nothing)` : ""));
  await writeJson(file.tools, tools);
  const withSchema = tools.filter((t) => Object.keys(t.required).length || t.outputs.length).length;
  console.log(`${tools.length} tools (${withSchema} with usable schemas)`);
  if (tools.length && withSchema === 0) console.warn("warning: no tool has schema data; results will rely on descriptions alone");

  let client: LlmClient | undefined;
  if (!values["no-llm"]) {
    const apiKey = process.env.GEMINI_API_KEY ?? process.env.GOOGLE_API_KEY;
    if (!apiKey) {
      throw new Error("GEMINI_API_KEY is not set (get one at https://aistudio.google.com/apikey, or pass --no-llm)");
    }
    const model = values.model ?? process.env.TOOLDAG_MODEL ?? DEFAULT_GEMINI_MODEL;
    client = await connectGemini({ apiKey, model });
    console.log(`inferring edges with ${model}`);
  }

  const result = await buildEdges({
    tools,
    client,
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

async function evaluate() {
  const sub = positionals[1];
  if (sub === "init") {
    const file = paths(values.out!);
    const [tools, edges] = await Promise.all([readJson<ToolInfo[]>(file.tools), readJson<Edge[]>(file.edges)]);
    const sheet = makeSheet(tools, edges, { size: Number(values.sample), seed: Number(values.seed) });
    const target = values.sheet ?? join(values.out!, "labels.json");
    await writeJson(target, sheet);
    console.log(`wrote ${target}: ${sheet.sample.slotsInSheet} of ${sheet.sample.slotsInSpec} inputs to label`);
  } else if (sub === "score") {
    const sheetFile = positionals[2];
    if (!sheetFile) throw new Error("usage: eval score <sheet.json>");
    const score = scoreSheet(await readJson<LabelSheet>(sheetFile));
    console.log(values.json ? JSON.stringify(score, null, 2) : formatScore(score));
  } else {
    throw new Error("usage: eval init | eval score <sheet.json>");
  }
}

const commands: Record<string, () => Promise<void>> = { build, render, validate, plan, eval: evaluate };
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
