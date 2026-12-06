import { describe, expect, test } from "bun:test";
import type { Edge } from "../src/types.ts";
import { indexTools, mergeEdges, validateEdges } from "../src/validate.ts";
import { tools } from "./fixtures.ts";

const good = {
  sourceTool: "GITHUB_CREATE_A_BLOB",
  targetTool: "GITHUB_CREATE_A_TREE",
  parameter: "blob_sha",
  reason: "Tree needs the blob sha",
};

describe("indexTools.resolve", () => {
  const index = indexTools(tools);

  test("accepts slugs, case-insensitive slugs and unique display names", () => {
    expect(index.resolve("GITHUB_LIST_ISSUES")?.slug).toBe("GITHUB_LIST_ISSUES");
    expect(index.resolve("github_list_issues")?.slug).toBe("GITHUB_LIST_ISSUES");
    expect(index.resolve("List Issues")?.slug).toBe("GITHUB_LIST_ISSUES");
  });

  test("refuses ambiguous display names and unknown tools", () => {
    const dup = indexTools([...tools, { ...tools[0]!, slug: "OTHER_LIST_ISSUES", toolkit: "other" }]);
    expect(dup.resolve("List issues")).toBeUndefined();
    expect(index.resolve("Create a tree house")).toBeUndefined();
  });
});

describe("validateEdges", () => {
  test("keeps a well-formed edge and tags its evidence", () => {
    const { edges, dropped } = validateEdges([good], tools, "llm");
    expect(dropped).toEqual([]);
    expect(edges).toEqual([{ ...good, evidence: "llm" }]);
  });

  test("drops edges that reference tools that do not exist", () => {
    const { edges, dropped } = validateEdges(
      [
        { ...good, sourceTool: "GITHUB_CREATE_A_TREEHOUSE" },
        { ...good, targetTool: "Create a tree" + "s" },
      ],
      tools,
    );
    expect(edges).toEqual([]);
    expect(dropped.map((d) => d.reason)).toEqual(["unknown_source", "unknown_target"]);
  });

  test("drops self edges, unknown parameters and malformed items", () => {
    const { edges, dropped } = validateEdges(
      [
        { ...good, sourceTool: good.targetTool },
        { ...good, parameter: "tree_oid" },
        { sourceTool: "x" },
        "not an edge",
        null,
      ],
      tools,
    );
    expect(edges).toEqual([]);
    expect(dropped.map((d) => d.reason)).toEqual(["self_edge", "unknown_parameter", "malformed", "malformed", "malformed"]);
  });

  test("normalizes names and parameters to their canonical form", () => {
    const { edges } = validateEdges([{ sourceTool: "Create a blob", targetTool: "github_create_a_tree", parameter: "Blob-SHA", reason: "r" }], tools);
    expect(edges[0]).toMatchObject({ sourceTool: "GITHUB_CREATE_A_BLOB", targetTool: "GITHUB_CREATE_A_TREE", parameter: "blob_sha" });
  });

  test("accepts optional parameters the target declares", () => {
    const { edges } = validateEdges([{ sourceTool: "GITHUB_LIST_ISSUES", targetTool: "GITHUB_UPDATE_AN_ISSUE", parameter: "title" }], tools);
    expect(edges).toHaveLength(1);
  });

  test("removes duplicates", () => {
    expect(validateEdges([good, good, { ...good, reason: "again" }], tools).edges).toHaveLength(1);
  });

  test("honours evidence already recorded on an edge", () => {
    expect(validateEdges([{ ...good, evidence: "both" }], tools, "llm").edges[0]?.evidence).toBe("both");
  });
});

describe("mergeEdges", () => {
  const schema: Edge = { ...good, reason: "schema reason", evidence: "schema" };
  const llm: Edge = { ...good, reason: "model reason", evidence: "llm" };

  test("marks edges found by both methods and keeps the model's wording", () => {
    expect(mergeEdges([schema], [llm])).toEqual([{ ...good, reason: "model reason", evidence: "both" }]);
  });

  test("does not mutate its inputs", () => {
    mergeEdges([schema], [llm]);
    expect(schema.evidence).toBe("schema");
  });

  test("returns a stable order", () => {
    const a: Edge = { ...good, targetTool: "B", evidence: "llm" };
    const b: Edge = { ...good, targetTool: "A", evidence: "llm" };
    expect(mergeEdges([a, b]).map((e) => e.targetTool)).toEqual(["A", "B"]);
  });
});
