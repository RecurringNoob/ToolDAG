import { isDestructive, isIdLike, verbRank, type ParamCandidates } from "./candidates.ts";
import type { LlmClient } from "./llm.ts";
import type { ToolInfo } from "./types.ts";

export interface InferOptions {
  client: LlmClient;
  tools: ToolInfo[];
  candidates: ParamCandidates[];
  /** Consumer tools per request. */
  batchSize?: number;
  /** Pause before retrying a failed request, which also gives rate limits time to clear. */
  retryDelayMs?: number;
  onProgress?: (done: number, total: number) => void;
}

export interface InferResult {
  /** Unvalidated edges exactly as the model produced them. */
  edges: unknown[];
  failedBatches: number;
}

/** Largest producer list sent whole. Bigger toolkits get a per-batch list of suggested producers instead. */
export const MAX_CATALOGUE = 300;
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

const producersOf = (tools: ToolInfo[], toolkit: string): ToolInfo[] =>
  tools.filter((t) => t.toolkit === toolkit && !isDestructive(t.slug) && verbRank(t.slug) <= 1);

/** Tools worth listing as possible producers: read and create tools, never destructive ones. */
export function producerCatalogue(tools: ToolInfo[], toolkit: string): ToolInfo[] {
  return producersOf(tools, toolkit).slice(0, MAX_CATALOGUE);
}

/**
 * The producers to show the model for one batch of consumers. A small toolkit is listed whole, so the model can
 * find producers the matcher missed. A large one (GitHub's API has hundreds) would not fit in a prompt, so only
 * the producers the matcher suggested for this batch are listed; the model then confirms or rejects them.
 */
export function catalogueForBatch(batch: ToolInfo[], candidates: ParamCandidates[], tools: ToolInfo[], toolkit: string): ToolInfo[] {
  const all = producersOf(tools, toolkit);
  if (all.length <= MAX_CATALOGUE) return all;
  const consumers = new Set(batch.map((t) => t.slug));
  const suggested = new Set(candidates.filter((c) => consumers.has(c.target)).flatMap((c) => c.candidates.map((x) => x.producer)));
  return all.filter((t) => suggested.has(t.slug));
}

export function buildPrompt(batch: ToolInfo[], candidates: ParamCandidates[], catalogue: ToolInfo[]): string {
  const suggestions = new Map<string, Record<string, { producer: string; field: string; match: string }[]>>();
  for (const c of candidates) {
    const forTool = suggestions.get(c.target) ?? {};
    forTool[c.parameter] = c.candidates.map(({ producer, field, strength }) => ({ producer, field, match: strength }));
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
- Each suggestion has a "match": "exact" and "noun" are strong; "field" only means a field with the same name exists in a tool about something else, so accept it only if that tool is a sensible source of the value.
- Tools from a different scope (for-org, for-repo, for-user) are not interchangeable.
- Prefer read tools (list, get, search) over create tools.
- Respond with ONLY a JSON object, no prose and no code fences. Use an empty "edges" array if there are no dependencies.

Schema: {"edges": [{"sourceTool": "SLUG_RUNS_FIRST", "targetTool": "SLUG_NEEDS_VALUE", "parameter": "parameter_name", "reason": "one short sentence"}]}

CONSUMERS:
${JSON.stringify(consumers, null, 1)}

CATALOGUE:
${catalogue.map((t) => `${t.slug} | ${t.name}`).join("\n")}
`;
}

const sleep = (ms: number) => (ms > 0 ? new Promise<void>((resolve) => setTimeout(resolve, ms)) : Promise.resolve());

/** Ask the model for dependency edges, one batch of consumer tools at a time. Failed batches are retried once, then skipped. */
export async function inferEdges(options: InferOptions): Promise<InferResult> {
  const { client, tools, candidates, batchSize = 15, retryDelayMs = 2000, onProgress } = options;

  const consumers = tools.filter((t) => Object.keys(t.required).some(isIdLike));
  const toolkits = [...new Set(consumers.map((t) => t.toolkit))];

  const jobs: { batch: ToolInfo[]; catalogue: ToolInfo[] }[] = [];
  for (const toolkit of toolkits) {
    const inToolkit = consumers.filter((t) => t.toolkit === toolkit);
    for (let i = 0; i < inToolkit.length; i += batchSize) {
      const batch = inToolkit.slice(i, i + batchSize);
      jobs.push({ batch, catalogue: catalogueForBatch(batch, candidates, tools, toolkit) });
    }
  }

  const edges: unknown[] = [];
  let failedBatches = 0;
  for (const [index, job] of jobs.entries()) {
    const prompt = buildPrompt(job.batch, candidates, job.catalogue);
    let done = false;
    for (let attempt = 0; attempt < 2 && !done; attempt++) {
      try {
        edges.push(...parseJsonArray(await client.complete(prompt)));
        done = true;
      } catch (error) {
        if (attempt === 1) console.error(`batch ${index + 1}/${jobs.length} failed:`, (error as Error).message);
        else await sleep(retryDelayMs);
      }
    }
    if (!done) failedBatches++;
    onProgress?.(index + 1, jobs.length);
  }
  return { edges, failedBatches };
}
