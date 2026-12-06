import { isDestructive, isIdLike, verbRank, type ParamCandidates } from "./candidates.ts";
import type { ToolInfo } from "./types.ts";

/** The slice of the OpenAI client we use, so tests can pass a stub. */
export interface ChatClient {
  chat: {
    completions: {
      create(args: {
        model: string;
        temperature?: number;
        messages: { role: "system" | "user"; content: string }[];
      }): Promise<{ choices: { message: { content?: string | null } }[] }>;
    };
  };
}

export interface InferOptions {
  client: ChatClient;
  model: string;
  tools: ToolInfo[];
  candidates: ParamCandidates[];
  /** Consumer tools per request. */
  batchSize?: number;
  onProgress?: (done: number, total: number) => void;
}

export interface InferResult {
  /** Unvalidated edges exactly as the model produced them. */
  edges: unknown[];
  failedBatches: number;
}

const MAX_CATALOGUE = 300;
const PROMPT_DESCRIPTION = 160;

/** Extract the first complete JSON array from a model reply, tolerating code fences and surrounding prose. */
export function parseJsonArray(text: string): unknown[] {
  const cleaned = text.replace(/```(?:json)?/gi, "");
  const start = cleaned.indexOf("[");
  if (start === -1) throw new Error("no JSON array in response");

  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < cleaned.length; i++) {
    const ch = cleaned[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "[") depth++;
    else if (ch === "]" && --depth === 0) {
      const parsed: unknown = JSON.parse(cleaned.slice(start, i + 1));
      if (!Array.isArray(parsed)) throw new Error("parsed value is not an array");
      return parsed;
    }
  }
  throw new Error("unterminated JSON array");
}

/** Tools worth listing as possible producers: read and create tools, never destructive ones. */
export function producerCatalogue(tools: ToolInfo[], toolkit: string): ToolInfo[] {
  return tools
    .filter((t) => t.toolkit === toolkit && !isDestructive(t.slug) && verbRank(t.slug) <= 1)
    .slice(0, MAX_CATALOGUE);
}

export function buildPrompt(batch: ToolInfo[], candidates: ParamCandidates[], catalogue: ToolInfo[]): string {
  const suggestions = new Map<string, Record<string, { producer: string; field: string }[]>>();
  for (const c of candidates) {
    const forTool = suggestions.get(c.target) ?? {};
    forTool[c.parameter] = c.candidates.map(({ producer, field }) => ({ producer, field }));
    suggestions.set(c.target, forTool);
  }

  const consumers = batch.map((t) => ({
    slug: t.slug,
    name: t.name,
    description: t.description.slice(0, PROMPT_DESCRIPTION),
    required: Object.fromEntries(Object.entries(t.required).filter(([p]) => isIdLike(p))),
    suggestedProducers: suggestions.get(t.slug) ?? {},
  }));

  return `You are building a dependency graph between API tools so an AI agent knows what to call before it calls a tool.

Tool B depends on tool A for parameter P when B requires P and the only sensible way to get a value for P is the output of A (for example an id returned by a list, search or create tool).

Rules:
- Only consider the required parameters listed for each consumer. Values an end user supplies directly (names, text, dates, owners, search queries) are not dependencies.
- Use tool slugs exactly as written. Never invent tools or parameters.
- "targetTool" must be one of the CONSUMERS. "sourceTool" must be one of the CATALOGUE slugs.
- Prefer a suggested producer when it fits; pick another catalogue tool only if it clearly returns the value.
- Prefer read tools (list, get, search) over create tools.
- Respond with ONLY a JSON array, no prose and no code fences. Use [] if there are no dependencies.

Schema: [{"sourceTool": "SLUG_RUNS_FIRST", "targetTool": "SLUG_NEEDS_VALUE", "parameter": "parameter_name", "reason": "one short sentence"}]

CONSUMERS:
${JSON.stringify(consumers, null, 1)}

CATALOGUE:
${catalogue.map((t) => `${t.slug} | ${t.name}`).join("\n")}
`;
}

async function askModel(client: ChatClient, model: string, prompt: string): Promise<unknown[]> {
  const response = await client.chat.completions.create({
    model,
    temperature: 0,
    messages: [{ role: "user", content: prompt }],
  });
  return parseJsonArray(response.choices[0]?.message?.content ?? "[]");
}

/** Ask the model for dependency edges, one batch of consumer tools at a time. Failed batches are retried once, then skipped. */
export async function inferEdges(options: InferOptions): Promise<InferResult> {
  const { client, model, tools, candidates, batchSize = 15, onProgress } = options;

  const consumers = tools.filter((t) => Object.keys(t.required).some(isIdLike));
  const toolkits = [...new Set(consumers.map((t) => t.toolkit))];

  const jobs: { batch: ToolInfo[]; catalogue: ToolInfo[] }[] = [];
  for (const toolkit of toolkits) {
    const inToolkit = consumers.filter((t) => t.toolkit === toolkit);
    const catalogue = producerCatalogue(tools, toolkit);
    for (let i = 0; i < inToolkit.length; i += batchSize) jobs.push({ batch: inToolkit.slice(i, i + batchSize), catalogue });
  }

  const edges: unknown[] = [];
  let failedBatches = 0;
  for (const [index, job] of jobs.entries()) {
    const prompt = buildPrompt(job.batch, candidates, job.catalogue);
    let done = false;
    for (let attempt = 0; attempt < 2 && !done; attempt++) {
      try {
        edges.push(...(await askModel(client, model, prompt)));
        done = true;
      } catch (error) {
        if (attempt === 1) console.error(`batch ${index + 1}/${jobs.length} failed:`, (error as Error).message);
      }
    }
    if (!done) failedBatches++;
    onProgress?.(index + 1, jobs.length);
  }
  return { edges, failedBatches };
}
