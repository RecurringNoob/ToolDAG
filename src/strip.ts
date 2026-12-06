import type { JsonSchemaObject, RawTool, ToolInfo } from "./types.ts";

const MAX_DESCRIPTION = 240;
const MAX_OUTPUT_PATHS = 40;
const MAX_DEPTH = 4;
/** Envelope fields Composio adds to every response; they never carry data for a downstream tool. */
const ENVELOPE_FIELDS = new Set(["successful", "successfull", "error", "log_id"]);

function typeOf(prop: any): string {
  const t = prop?.type;
  if (Array.isArray(t)) return t.join("|");
  return typeof t === "string" ? t : "unknown";
}

/**
 * Collect the dotted path of every leaf field in a JSON schema.
 * Arrays are marked with `[]`, e.g. `items[].id`.
 */
export function flattenOutputs(schema: JsonSchemaObject | undefined): string[] {
  const out: string[] = [];

  const walk = (props: Record<string, any> | undefined, prefix: string, depth: number) => {
    if (!props) return;
    for (const [key, prop] of Object.entries(props)) {
      if (out.length >= MAX_OUTPUT_PATHS) return;
      const path = prefix ? `${prefix}.${key}` : key;
      const isObject = prop?.type === "object" && prop.properties;
      const isObjectArray = prop?.type === "array" && prop.items?.type === "object" && prop.items.properties;
      if (depth < MAX_DEPTH && isObject) walk(prop.properties, path, depth + 1);
      else if (depth < MAX_DEPTH && isObjectArray) walk(prop.items.properties, `${path}[]`, depth + 1);
      else out.push(path);
    }
  };

  const root = schema?.properties ?? {};
  for (const [key, prop] of Object.entries(root)) {
    if (ENVELOPE_FIELDS.has(key)) continue;
    // Composio wraps the payload in a top-level `data` object; unwrap it so paths start at the payload.
    if (key === "data" && prop?.type === "object" && prop.properties) walk(prop.properties, "", 0);
    else walk({ [key]: prop }, "", 0);
  }
  return out;
}

/** Reduce a raw SDK tool to the fields needed for dependency analysis. Returns null if it has no identifier. */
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
