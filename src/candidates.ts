import type { Edge, ToolInfo } from "./types.ts";

/**
 * `exact`: an output field has the same name as the parameter (`thread_id` <- `threadId`).
 * `noun`:  parameter is `<noun>_<id|number|sha|...>`, a producer for that noun returns a bare `id`/`number`/`sha`.
 */
export type MatchStrength = "exact" | "noun";

export interface Candidate {
  producer: string;
  field: string;
  strength: MatchStrength;
}

export interface ParamCandidates {
  target: string;
  parameter: string;
  candidates: Candidate[];
}

export interface CandidateOptions {
  /** Max candidates kept per (target, parameter). */
  topK?: number;
  /** Allow producers from a different toolkit than the consumer. Off by default: cross-toolkit name matches are mostly noise. */
  crossToolkit?: boolean;
}

const ID_SUFFIX = /^(?:(.+?)_)?(ids?|numbers?|sha|key|uuid|slug)$/;
const DESTRUCTIVE = new Set(["DELETE", "REMOVE", "CLEAR", "ABORT", "REVOKE", "CANCEL", "DISABLE", "TRASH"]);
const READ_VERBS = new Set(["LIST", "SEARCH", "FIND", "GET", "FETCH", "QUERY", "RETRIEVE"]);

/** Lowercase and strip everything but letters and digits, so `threadId`, `thread_id` and `Thread-ID` compare equal. */
export const norm = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]/g, "");

const toSnake = (s: string): string => s.replace(/([a-z0-9])([A-Z])/g, "$1_$2").replace(/-/g, "_").toLowerCase();

/** Split `calendar_id` into `{ noun: "calendar", suffix: "id" }`. Returns null for parameters that aren't identifier-like. */
export function splitParam(param: string): { noun: string; suffix: string } | null {
  const m = ID_SUFFIX.exec(toSnake(param));
  if (!m) return null;
  const suffix = (m[2] ?? "").replace(/s$/, "");
  return { noun: m[1] ?? "", suffix };
}

/** Identifier-like parameters are the ones that must come from another tool; free-form values come from the user. */
export const isIdLike = (param: string): boolean => splitParam(param) !== null;

export function isDestructive(slug: string): boolean {
  return slug.split("_").some((t) => DESTRUCTIVE.has(t.toUpperCase()));
}

/** 0 for read-style tools, 1 for create-style, 2 for everything else. Lower is a better producer. */
export function verbRank(slug: string): number {
  const tokens = slug.split("_").map((t) => t.toUpperCase());
  if (tokens.some((t) => READ_VERBS.has(t))) return 0;
  if (tokens.includes("CREATE")) return 1;
  return 2;
}

const leafOf = (path: string): string => (path.split(".").pop() ?? path).replace(/\[\]$/, "");

/** For every required, identifier-like input, list the tools whose output could supply it. */
export function findCandidates(tools: ToolInfo[], options: CandidateOptions = {}): ParamCandidates[] {
  const topK = options.topK ?? 5;

  const byLeaf = new Map<string, { tool: ToolInfo; path: string }[]>();
  for (const tool of tools) {
    for (const path of tool.outputs) {
      const key = norm(leafOf(path));
      const list = byLeaf.get(key) ?? [];
      list.push({ tool, path });
      byLeaf.set(key, list);
    }
  }

  const results: ParamCandidates[] = [];
  for (const target of tools) {
    for (const parameter of Object.keys(target.required)) {
      const split = splitParam(parameter);
      if (!split) continue;

      const found = new Map<string, Candidate>();
      const consider = (tool: ToolInfo, path: string, strength: MatchStrength) => {
        if (tool.slug === target.slug || isDestructive(tool.slug)) return;
        if (!options.crossToolkit && tool.toolkit !== target.toolkit) return;
        // A tool that itself requires this value only echoes it back (Get/Update an issue both take and return
        // `issue_number`), so it cannot be where the value comes from.
        if (Object.keys(tool.required).some((p) => norm(p) === norm(parameter))) return;
        const existing = found.get(tool.slug);
        if (existing && (existing.strength === "exact" || strength === "noun")) return;
        found.set(tool.slug, { producer: tool.slug, field: path, strength });
      };

      // A bare `id` or `number` says nothing about what it identifies, so it can't be matched by name alone.
      if (split.noun) {
        for (const hit of byLeaf.get(norm(parameter)) ?? []) consider(hit.tool, hit.path, "exact");

        const noun = norm(split.noun);
        for (const hit of byLeaf.get(split.suffix) ?? []) {
          if (norm(hit.tool.slug).includes(noun) || norm(hit.tool.name).includes(noun)) consider(hit.tool, hit.path, "noun");
        }
      }

      const ranked = [...found.values()].sort(
        (a, b) =>
          Number(b.strength === "exact") - Number(a.strength === "exact") ||
          verbRank(a.producer) - verbRank(b.producer) ||
          a.producer.localeCompare(b.producer),
      );
      if (ranked.length) results.push({ target: target.slug, parameter, candidates: ranked.slice(0, topK) });
    }
  }
  return results;
}

/**
 * Turn candidates into edges without any LLM. Exact name matches are kept; noun matches are only
 * used when no exact match exists, and only the two best are kept, to protect precision.
 */
export function schemaEdges(candidates: ParamCandidates[]): Edge[] {
  const edges: Edge[] = [];
  for (const { target, parameter, candidates: list } of candidates) {
    const exact = list.filter((c) => c.strength === "exact");
    const chosen = exact.length ? exact : list.slice(0, 2);
    for (const c of chosen) {
      edges.push({
        sourceTool: c.producer,
        targetTool: target,
        parameter,
        reason: `${target} requires \`${parameter}\`; ${c.producer} returns \`${c.field}\``,
        evidence: "schema",
      });
    }
  }
  return edges;
}
