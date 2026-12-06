import { findCandidates, schemaEdges } from "./candidates.ts";
import { graphStats, removeCycles, type GraphStats } from "./graph.ts";
import { inferEdges, type ChatClient } from "./infer.ts";
import type { DroppedEdge, Edge, ToolInfo } from "./types.ts";
import { mergeEdges, validateEdges } from "./validate.ts";

export interface BuildOptions {
  tools: ToolInfo[];
  /** Omit to build from schema matching only (no network, fully deterministic). */
  client?: ChatClient;
  model?: string;
  batchSize?: number;
  topK?: number;
  onProgress?: (done: number, total: number) => void;
}

export interface BuildResult {
  edges: Edge[];
  dropped: DroppedEdge[];
  stats: GraphStats;
  failedBatches: number;
}

/** Candidate matching, optional LLM inference, validation against the real tool list, then cycle removal. */
export async function buildEdges(options: BuildOptions): Promise<BuildResult> {
  const { tools, client, model = "", batchSize, topK, onProgress } = options;

  const candidates = findCandidates(tools, { topK });
  const fromSchema = schemaEdges(candidates);

  let fromLlm: Edge[] = [];
  let dropped: DroppedEdge[] = [];
  let failedBatches = 0;
  if (client) {
    const result = await inferEdges({ client, model, tools, candidates, batchSize, onProgress });
    const validated = validateEdges(result.edges, tools, "llm");
    fromLlm = validated.edges;
    dropped = validated.dropped;
    failedBatches = result.failedBatches;
  }

  const merged = mergeEdges(fromSchema, fromLlm);
  const acyclic = removeCycles(merged);
  dropped = [...dropped, ...acyclic.removed.map((edge): DroppedEdge => ({ reason: "creates_cycle", edge }))];

  return { edges: acyclic.edges, dropped, stats: graphStats(acyclic.edges, tools), failedBatches };
}
