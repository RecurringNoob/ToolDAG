import { readFile } from "node:fs/promises";
import { parse as parseYaml } from "yaml";
import type { JsonSchemaObject, RawTool } from "./types.ts";

type Json = any;

/** A schema reduced to the parts dependency analysis uses. */
interface Simple {
  type?: string;
  properties?: Record<string, Simple>;
  required?: string[];
  items?: Simple;
}

const METHODS = ["get", "post", "put", "patch", "delete"] as const;
/** Levels of nested objects expanded. Matches the depth `flattenOutputs` reads; deeper structure is never used. */
const MAX_DEPTH = 4;
/** Guards against `allOf` chains that loop back on themselves. */
const MAX_HOPS = 25;

/** Parse a JSON or YAML OpenAPI 3 document. */
export function parseSpec(text: string): Json {
  const spec = text.trimStart().startsWith("{") ? JSON.parse(text) : parseYaml(text);
  if (!spec || typeof spec !== "object") throw new Error("not an OpenAPI document");
  if (typeof spec.swagger === "string") throw new Error("Swagger 2.0 documents are not supported; convert to OpenAPI 3 first");
  if (!spec.paths || typeof spec.paths !== "object") throw new Error("not an OpenAPI document (no `paths`)");
  return spec;
}

/** Load a spec from a file path or an http(s) URL. */
export async function loadSpec(source: string): Promise<Json> {
  let text: string;
  if (/^https?:\/\//i.test(source)) {
    const response = await fetch(source);
    if (!response.ok) throw new Error(`${source}: HTTP ${response.status}`);
    text = await response.text();
  } else {
    text = await readFile(source, "utf8");
  }
  try {
    return parseSpec(text);
  } catch (error) {
    throw new Error(`${source}: ${(error as Error).message}`);
  }
}

const lastSegment = (ref: string): string => decodeURIComponent(ref.split("/").pop() ?? ref);

function normalizeType(type: unknown): string | undefined {
  if (typeof type === "string") return type;
  if (Array.isArray(type)) return type.find((t) => t !== "null") ?? "null"; // OpenAPI 3.1: ["string", "null"]
  return undefined;
}

/**
 * Convert every operation in an OpenAPI 3 document into a tool definition.
 *
 * - The tool slug is the `operationId` (or `METHOD /path` when there is none).
 * - Inputs are path and query parameters plus the JSON request body's properties. Path parameters
 *   and parameters or body fields marked `required` become required inputs.
 * - Outputs are the properties of the first 2xx JSON response. A response that is a bare array is
 *   exposed as `items[]`, the same shape Google's list endpoints use.
 */
export function openApiToRawTools(spec: Json, toolkit: string): RawTool[] {
  const deref = (ref: string): Json => {
    if (!ref.startsWith("#/")) return undefined; // external references are not followed
    let node: Json = spec;
    for (const part of ref.slice(2).split("/")) {
      node = node?.[decodeURIComponent(part).replace(/~1/g, "/").replace(/~0/g, "~")];
      if (node === undefined) return undefined;
    }
    return node;
  };

  /** Follow a chain of `$ref`s to the object it points at. */
  const follow = (node: Json): Json => {
    let current = node;
    for (let i = 0; i < 20 && typeof current?.$ref === "string"; i++) current = deref(current.$ref);
    return current;
  };

  const cache = new Map<string, Simple>();

  const leafType = (node: Json): string | undefined => {
    const schema = follow(node);
    return normalizeType(schema?.type) ?? (schema?.properties ? "object" : schema?.items ? "array" : undefined);
  };

  const merge = (a: Simple, b: Simple): Simple => {
    const type = a.type ?? b.type;
    const items = a.items ?? b.items;
    const required = [...new Set([...(a.required ?? []), ...(b.required ?? [])])];
    return {
      ...(type ? { type } : {}),
      ...(a.properties || b.properties ? { properties: { ...b.properties, ...a.properties } } : {}),
      ...(required.length ? { required } : {}),
      ...(items ? { items } : {}),
    };
  };

  const own = (schema: Json, depth: number): Simple => {
    const out: Simple = {};
    const type = normalizeType(schema.type);
    if (type) out.type = type;
    if (schema.properties && typeof schema.properties === "object") {
      out.type ??= "object";
      out.properties = {};
      for (const [key, child] of Object.entries(schema.properties)) {
        out.properties[key] = depth < MAX_DEPTH ? simplify(child, depth + 1) : { type: leafType(child) as string };
      }
      if (Array.isArray(schema.required)) out.required = schema.required.filter((k: unknown): k is string => typeof k === "string");
    }
    if (schema.items) {
      out.type ??= "array";
      out.items = depth < MAX_DEPTH ? simplify(schema.items, depth + 1) : { type: leafType(schema.items) as string };
    }
    return out;
  };

  /** Resolve `$ref`, merge `allOf`, and union `oneOf`/`anyOf` (whose members are never required) into one simple schema. */
  const simplify = (node: Json, depth: number, hops = 0): Simple => {
    const key = typeof node?.$ref === "string" ? `${node.$ref}@${depth}` : undefined;
    if (key) {
      const hit = cache.get(key);
      if (hit) return hit;
    }
    const schema = follow(node);
    let result: Simple = {};
    if (schema && typeof schema === "object" && hops < MAX_HOPS) {
      result = own(schema, depth);
      for (const member of schema.allOf ?? []) result = merge(result, simplify(member, depth, hops + 1));
      for (const member of [...(schema.oneOf ?? []), ...(schema.anyOf ?? [])]) {
        const { required: _ignored, ...optional } = simplify(member, depth, hops + 1);
        result = merge(result, optional);
      }
    }
    if (key) cache.set(key, result);
    return result;
  };

  const jsonSchemaOf = (container: Json): Json => {
    const content = follow(container)?.content;
    if (!content || typeof content !== "object") return undefined;
    const types = Object.keys(content);
    const type = types.find((t) => t === "application/json") ?? types.find((t) => /json/i.test(t)) ?? types[0];
    return type ? content[type]?.schema : undefined;
  };

  const inputsOf = (pathItem: Json, op: Json): JsonSchemaObject => {
    const params = new Map<string, Json>();
    for (const raw of [...(pathItem.parameters ?? []), ...(op.parameters ?? [])]) {
      const param = follow(raw);
      if (param?.name && (param.in === "path" || param.in === "query")) params.set(`${param.in}:${param.name}`, param);
    }

    const properties: Record<string, Simple> = {};
    const required: string[] = [];
    for (const param of params.values()) {
      properties[param.name] = { type: leafType(param.schema ?? {}) ?? normalizeType(param.type) ?? "unknown" };
      if (param.in === "path" || param.required === true) required.push(param.name);
    }

    const bodySchema = jsonSchemaOf(op.requestBody);
    if (bodySchema) {
      const body = simplify(bodySchema, 0);
      for (const [name, schema] of Object.entries(body.properties ?? {})) {
        if (name in properties) continue; // a path or query parameter of the same name wins
        properties[name] = { type: schema.type ?? "unknown" };
        if (body.required?.includes(name)) required.push(name);
      }
    }
    return { type: "object", properties, required };
  };

  const successResponse = (op: Json): Json => {
    const responses = op.responses ?? {};
    for (const code of Object.keys(responses).filter((c) => /^2\d\d$/.test(c)).sort()) {
      const schema = jsonSchemaOf(responses[code]);
      if (schema) return schema;
    }
    return undefined;
  };

  /** Names of the response schemas (`AclRule`), including the element type of a list or of a list wrapper's array field. */
  const resourceNames = (schemaNode: Json): string[] => {
    const names = new Set<string>();
    const add = (node: Json) => {
      if (typeof node?.$ref === "string") names.add(lastSegment(node.$ref));
    };
    add(schemaNode);
    const root = follow(schemaNode);
    if (root?.type === "array") add(root.items);
    for (const child of Object.values(root?.properties ?? {}) as Json[]) if (child?.type === "array") add(child.items);
    return [...names];
  };

  const outputsOf = (schemaNode: Json): JsonSchemaObject => {
    if (!schemaNode) return { type: "object", properties: {} };
    const simple = simplify(schemaNode, 0);
    if (simple.type === "array") return { type: "object", properties: { items: simple } };
    return { type: "object", properties: simple.properties ?? {} };
  };

  const tools: RawTool[] = [];
  for (const [path, pathItem] of Object.entries<Json>(spec.paths)) {
    for (const method of METHODS) {
      const op = pathItem?.[method];
      if (!op || typeof op !== "object") continue;

      const summary = typeof op.summary === "string" ? op.summary.trim() : "";
      const description = typeof op.description === "string" ? op.description.trim() : "";
      const response = successResponse(op);

      tools.push({
        slug: op.operationId ?? `${method.toUpperCase()} ${path}`,
        name: summary || op.operationId || `${method.toUpperCase()} ${path}`,
        description: !description || description.startsWith(summary) ? description : summary ? `${summary}. ${description}` : description,
        isDeprecated: op.deprecated === true,
        toolkit: { slug: toolkit },
        resources: response ? resourceNames(response) : [],
        inputParameters: inputsOf(pathItem, op),
        outputParameters: outputsOf(response),
      });
    }
  }
  return tools;
}
