import { z } from "zod";

/** Minimal structural view of a raw tool as returned by `@composio/core`. */
export interface RawTool {
  slug?: string;
  name?: string;
  description?: string;
  isDeprecated?: boolean;
  toolkit?: { slug: string; name?: string };
  inputParameters?: JsonSchemaObject;
  outputParameters?: JsonSchemaObject;
}

export interface JsonSchemaObject {
  type?: string;
  properties?: Record<string, any>;
  required?: string[];
}

/** Compressed tool definition: everything the dependency analysis needs, nothing else. */
export interface ToolInfo {
  /** Canonical identifier, e.g. `GITHUB_CREATE_A_BLOB`. */
  slug: string;
  /** Human-readable name, e.g. `Create a blob`. */
  name: string;
  /** Toolkit slug, e.g. `github`. */
  toolkit: string;
  description: string;
  /** Required input parameter -> JSON type. */
  required: Record<string, string>;
  /** Optional input parameter names. */
  optional: string[];
  /** Dotted paths of response fields, e.g. `items[].id`. */
  outputs: string[];
}

/** How an edge was discovered. `both` means schema matching and the LLM agreed. */
export type Evidence = "schema" | "llm" | "both";

export const EdgeSchema = z.object({
  sourceTool: z.string().min(1),
  targetTool: z.string().min(1),
  parameter: z.string().min(1),
  reason: z.string().default(""),
  evidence: z.enum(["schema", "llm", "both"]).optional(),
});

export interface Edge {
  /** Tool that must run first; it produces `parameter`. */
  sourceTool: string;
  /** Tool that needs `parameter`. */
  targetTool: string;
  parameter: string;
  reason: string;
  evidence: Evidence;
}

export type DropReason =
  | "malformed"
  | "unknown_source"
  | "unknown_target"
  | "self_edge"
  | "unknown_parameter"
  | "creates_cycle";

export interface DroppedEdge {
  reason: DropReason;
  edge: unknown;
}

export const edgeKey = (e: Pick<Edge, "sourceTool" | "targetTool" | "parameter">) =>
  `${e.sourceTool}\u0000${e.targetTool}\u0000${e.parameter}`;
