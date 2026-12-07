import { isCollectionRead, verbRank } from "./candidates.ts";
import { edgeKey, type Edge, type ToolInfo } from "./types.ts";

const EVIDENCE_RANK = { both: 0, schema: 1, llm: 2 } as const;

/** Find one cycle, returned as its edges in order, or null if the graph is acyclic. Deterministic for a given edge list. */
function findCycle(edges: Edge[]): Edge[] | null {
  const out = new Map<string, Edge[]>();
  const nodes = new Set<string>();
  for (const e of edges) {
    nodes.add(e.sourceTool).add(e.targetTool);
    out.set(e.sourceTool, [...(out.get(e.sourceTool) ?? []), e]);
  }
  for (const list of out.values()) list.sort((a, b) => a.targetTool.localeCompare(b.targetTool) || a.parameter.localeCompare(b.parameter));

  const state = new Map<string, "visiting" | "done">();
  const path: Edge[] = [];

  const visit = (node: string): Edge[] | null => {
    state.set(node, "visiting");
    for (const e of out.get(node) ?? []) {
      const next = state.get(e.targetTool);
      if (next === "visiting") {
        const from = path.findIndex((p) => p.sourceTool === e.targetTool);
        return [...(from === -1 ? [] : path.slice(from)), e];
      }
      if (!next) {
        path.push(e);
        const found = visit(e.targetTool);
        if (found) return found;
        path.pop();
      }
    }
    state.set(node, "done");
    return null;
  };
  for (const node of [...nodes].sort()) {
    if (state.has(node)) continue;
    const found = visit(node);
    if (found) return found;
  }
  return null;
}

/** True if any cycle exists. */
export const hasCycle = (edges: Edge[]): boolean => findCycle(edges) !== null;

/**
 * Of the edges in a cycle, the one least worth keeping: model-only before schema-backed, then update/upload
 * producers before read ones, then `get` producers before `list` producers (a `get` that returns a parent's id
 * as a plain foreign-key field is a worse source than the `list` that enumerates it).
 */
function weakest(cycle: Edge[]): Edge {
  const score = (e: Edge) => EVIDENCE_RANK[e.evidence] * 10 + verbRank(e.sourceTool) * 2 + (isCollectionRead(e.sourceTool) ? 0 : 1);
  return cycle.reduce((worst, e) => {
    const diff = score(e) - score(worst);
    return diff > 0 || (diff === 0 && edgeKey(e) > edgeKey(worst)) ? e : worst;
  });
}

/**
 * Remove edges until no cycle is left. Each cycle loses its weakest edge, so when a sensible
 * `list -> get` link is tangled with a bogus `update -> list` link, the bogus one goes.
 */
export function removeCycles(edges: Edge[]): { edges: Edge[]; removed: Edge[] } {
  const removed = new Set<string>();
  let remaining = edges;
  for (let cycle = findCycle(remaining); cycle; cycle = findCycle(remaining)) {
    const drop = weakest(cycle);
    removed.add(edgeKey(drop));
    remaining = remaining.filter((e) => edgeKey(e) !== edgeKey(drop));
  }
  return { edges: remaining, removed: edges.filter((e) => removed.has(edgeKey(e))) };
}

/** Order candidate producers for one parameter: agreed-on first, then read tools before create tools. */
export function rankEdges(edges: Edge[]): Edge[] {
  return [...edges].sort(
    (a, b) =>
      EVIDENCE_RANK[a.evidence] - EVIDENCE_RANK[b.evidence] ||
      verbRank(a.sourceTool) - verbRank(b.sourceTool) ||
      a.sourceTool.localeCompare(b.sourceTool),
  );
}

export interface Binding {
  parameter: string;
  /** Producer tool slug, or `"user"` when the value must come from the person. */
  source: string;
  reason?: string;
  /** Other tools that could also supply this parameter. */
  alternatives: string[];
}

export interface PlanStep {
  tool: string;
  name: string;
  bindings: Binding[];
}

export interface Plan {
  target: string;
  /** Execution order: prerequisites first, `target` last. */
  steps: PlanStep[];
}

/**
 * Work out what must happen before `target` can run: which tools to call first and which values to ask the user for.
 * Where several producers exist for one parameter, the best-ranked one is used and the rest are listed as alternatives.
 */
export function resolvePlan(edges: Edge[], tools: ToolInfo[], target: string): Plan {
  const bySlug = new Map(tools.map((t) => [t.slug, t]));
  const targetTool = bySlug.get(target);
  if (!targetTool) throw new Error(`unknown tool: ${target}`);

  const incoming = new Map<string, Edge[]>();
  for (const e of edges) {
    const key = `${e.targetTool}\u0000${e.parameter}`;
    incoming.set(key, [...(incoming.get(key) ?? []), e]);
  }

  const steps: PlanStep[] = [];
  const done = new Set<string>();
  const visiting = new Set<string>();

  const visit = (slug: string) => {
    if (done.has(slug)) return;
    visiting.add(slug);
    const tool = bySlug.get(slug);
    const bindings: Binding[] = [];
    for (const parameter of Object.keys(tool?.required ?? {})) {
      const options = rankEdges(incoming.get(`${slug}\u0000${parameter}`) ?? []).filter((e) => !visiting.has(e.sourceTool));
      const best = options[0];
      if (best) {
        visit(best.sourceTool);
        bindings.push({
          parameter,
          source: best.sourceTool,
          reason: best.reason,
          alternatives: options.slice(1).map((e) => e.sourceTool),
        });
      } else {
        bindings.push({ parameter, source: "user", alternatives: [] });
      }
    }
    visiting.delete(slug);
    done.add(slug);
    steps.push({ tool: slug, name: tool?.name ?? slug, bindings });
  };

  visit(target);
  return { target, steps };
}

export interface GraphStats {
  tools: number;
  toolsInGraph: number;
  edges: number;
  byEvidence: Record<"schema" | "llm" | "both", number>;
  /** Number of tools on the longest prerequisite chain. */
  longestChain: number;
}

/** Summary numbers. Expects an acyclic edge list (run `removeCycles` first). */
export function graphStats(edges: Edge[], tools: ToolInfo[]): GraphStats {
  const nodes = new Set<string>();
  const out = new Map<string, string[]>();
  const byEvidence = { schema: 0, llm: 0, both: 0 };
  for (const e of edges) {
    nodes.add(e.sourceTool).add(e.targetTool);
    out.set(e.sourceTool, [...(out.get(e.sourceTool) ?? []), e.targetTool]);
    byEvidence[e.evidence]++;
  }

  const memo = new Map<string, number>();
  const depth = (node: string, trail: Set<string>): number => {
    const cached = memo.get(node);
    if (cached !== undefined) return cached;
    if (trail.has(node)) return 0;
    trail.add(node);
    const best = 1 + Math.max(0, ...(out.get(node) ?? []).map((n) => depth(n, trail)));
    trail.delete(node);
    memo.set(node, best);
    return best;
  };

  return {
    tools: tools.length,
    toolsInGraph: nodes.size,
    edges: edges.length,
    byEvidence,
    longestChain: Math.max(0, ...[...nodes].map((n) => depth(n, new Set()))),
  };
}
