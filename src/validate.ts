import { norm } from "./candidates.ts";
import { EdgeSchema, edgeKey, type DroppedEdge, type Edge, type Evidence, type ToolInfo } from "./types.ts";

export interface ToolIndex {
  bySlug: Map<string, ToolInfo>;
  /** Resolve a slug, a case-insensitive slug, or a display name that is unique across the tool list. */
  resolve(ref: string): ToolInfo | undefined;
}

export function indexTools(tools: ToolInfo[]): ToolIndex {
  const bySlug = new Map(tools.map((t) => [t.slug, t]));
  const byLowerSlug = new Map<string, ToolInfo[]>();
  const byName = new Map<string, ToolInfo[]>();
  for (const tool of tools) {
    for (const [map, key] of [
      [byLowerSlug, tool.slug.toLowerCase()],
      [byName, norm(tool.name)],
    ] as const) {
      map.set(key, [...(map.get(key) ?? []), tool]);
    }
  }
  const unique = (list: ToolInfo[] | undefined) => (list?.length === 1 ? list[0] : undefined);

  return {
    bySlug,
    resolve: (ref) => bySlug.get(ref) ?? unique(byLowerSlug.get(ref.toLowerCase())) ?? unique(byName.get(norm(ref))),
  };
}

/** Find the declared input name a model-written parameter refers to, tolerating case and separator differences. */
function snapParameter(tool: ToolInfo, parameter: string): string | undefined {
  const names = [...Object.keys(tool.required), ...tool.optional];
  return names.find((n) => n === parameter) ?? names.find((n) => norm(n) === norm(parameter));
}

export interface ValidationResult {
  edges: Edge[];
  dropped: DroppedEdge[];
}

/**
 * Check raw edges against the real tool list. Every kept edge references two existing, distinct tools
 * and a parameter the target tool actually declares; slugs and parameter names are normalized to their canonical form.
 */
export function validateEdges(raw: unknown[], tools: ToolInfo[], evidence: Evidence = "llm"): ValidationResult {
  const index = indexTools(tools);
  const kept = new Map<string, Edge>();
  const dropped: DroppedEdge[] = [];

  for (const item of raw) {
    const parsed = EdgeSchema.safeParse(item);
    if (!parsed.success) {
      dropped.push({ reason: "malformed", edge: item });
      continue;
    }
    const { sourceTool, targetTool, parameter, reason, evidence: declared } = parsed.data;

    const source = index.resolve(sourceTool);
    if (!source) {
      dropped.push({ reason: "unknown_source", edge: item });
      continue;
    }
    const target = index.resolve(targetTool);
    if (!target) {
      dropped.push({ reason: "unknown_target", edge: item });
      continue;
    }
    if (source.slug === target.slug) {
      dropped.push({ reason: "self_edge", edge: item });
      continue;
    }
    const snapped = snapParameter(target, parameter);
    if (!snapped) {
      dropped.push({ reason: "unknown_parameter", edge: item });
      continue;
    }

    const edge: Edge = { sourceTool: source.slug, targetTool: target.slug, parameter: snapped, reason, evidence: declared ?? evidence };
    if (!kept.has(edgeKey(edge))) kept.set(edgeKey(edge), edge);
  }
  return { edges: [...kept.values()], dropped };
}

/** Combine edge lists. An edge found by more than one method is marked `both` and keeps the model's wording. */
export function mergeEdges(...lists: Edge[][]): Edge[] {
  const merged = new Map<string, Edge>();
  for (const edge of lists.flat()) {
    const key = edgeKey(edge);
    const existing = merged.get(key);
    if (!existing) {
      merged.set(key, { ...edge });
      continue;
    }
    if (existing.evidence !== edge.evidence) existing.evidence = "both";
    if (edge.evidence === "llm" && edge.reason) existing.reason = edge.reason;
  }
  return [...merged.values()].sort(
    (a, b) =>
      a.targetTool.localeCompare(b.targetTool) || a.parameter.localeCompare(b.parameter) || a.sourceTool.localeCompare(b.sourceTool),
  );
}
