import type { JsonSchemaObject, RawTool, ToolInfo } from "./types.ts";

const MAX_DESCRIPTION = 240;
const MAX_OUTPUT_PATHS = 60;
const MAX_DEPTH = 4;

function typeOf(prop: any): string {
  const t = prop?.type;
  if (Array.isArray(t)) return t.join("|");
  return typeof t === "string" ? t : "unknown";
}

/**
 * Collect the dotted path of every leaf field in a JSON schema, shallowest first.
 * Arrays of objects are marked with `[]`, e.g. `items[].id`. Breadth-first order means an item's own
 * fields (`id`, `number`) are always listed before fields of nested objects (`user.login`), so the
 * path cap never hides the fields that matter most for matching.
 */
export function flattenOutputs(schema: JsonSchemaObject | undefined): string[] {
  const out: string[] = [];
  let level: { props: Record<string, any>; prefix: string }[] = [{ props: schema?.properties ?? {}, prefix: "" }];

  for (let depth = 0; level.length && depth <= MAX_DEPTH; depth++) {
    const next: typeof level = [];
    for (const { props, prefix } of level) {
      for (const [key, prop] of Object.entries(props)) {
        const path = prefix ? `${prefix}.${key}` : key;
        if (depth < MAX_DEPTH && prop?.type === "object" && prop.properties) next.push({ props: prop.properties, prefix: path });
        else if (depth < MAX_DEPTH && prop?.type === "array" && prop.items?.type === "object" && prop.items.properties)
          next.push({ props: prop.items.properties, prefix: `${path}[]` });
        else if (out.length < MAX_OUTPUT_PATHS) out.push(path);
      }
    }
    level = next;
  }
  return out;
}

/** Reduce a raw tool definition to the fields needed for dependency analysis. Returns null if it has no identifier. */
export function stripTool(raw: RawTool): ToolInfo | null {
  const slug = raw.slug ?? raw.name;
  if (!slug) return null;

  const props = raw.inputParameters?.properties ?? {};
  const requiredNames = raw.inputParameters?.required ?? [];

  const required: Record<string, string> = {};
  for (const key of requiredNames) required[key] = typeOf(props[key]);
  const optional = Object.keys(props).filter((key) => !(key in required));

  return {
    slug,
    name: raw.name ?? slug,
    toolkit: raw.toolkit?.slug ?? slug.split("_")[0]?.toLowerCase() ?? "unknown",
    description: (raw.description ?? "").replace(/\s+/g, " ").trim().slice(0, MAX_DESCRIPTION),
    required,
    optional,
    outputs: flattenOutputs(raw.outputParameters),
    ...(raw.resources?.length ? { resources: raw.resources } : {}),
  };
}

/** Strip a list of raw tools, skipping deprecated ones and de-duplicating by slug. */
export function stripTools(rawTools: RawTool[]): ToolInfo[] {
  const seen = new Set<string>();
  const tools: ToolInfo[] = [];
  for (const raw of rawTools) {
    if (raw.isDeprecated) continue;
    const tool = stripTool(raw);
    if (!tool || seen.has(tool.slug)) continue;
    seen.add(tool.slug);
    tools.push(tool);
  }
  return tools;
}
