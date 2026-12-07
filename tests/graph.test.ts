import { describe, expect, test } from "bun:test";
import { graphStats, hasCycle, rankEdges, removeCycles, resolvePlan } from "../src/graph.ts";
import type { Edge } from "../src/types.ts";
import { tool, tools } from "./fixtures.ts";

const edge = (sourceTool: string, targetTool: string, parameter: string, evidence: Edge["evidence"] = "schema"): Edge => ({
  sourceTool,
  targetTool,
  parameter,
  reason: "",
  evidence,
});

describe("removeCycles", () => {
  test("leaves an acyclic graph untouched", () => {
    const edges = [edge("A", "B", "x"), edge("B", "C", "y")];
    expect(removeCycles(edges)).toEqual({ edges, removed: [] });
  });

  test("removes exactly one edge to break a cycle", () => {
    const edges = [edge("A", "B", "x"), edge("B", "C", "y"), edge("C", "A", "z"), edge("A", "D", "w")];
    const { edges: kept, removed } = removeCycles(edges);
    expect(removed).toHaveLength(1);
    expect(removeCycles(kept).removed).toEqual([]);
    expect(kept).toHaveLength(3);
  });

  test("drops the weakest edge of a cycle: a model-only or update-tool edge before a list-tool edge", () => {
    // list -> get is the sensible link; update -> list closes a cycle through it.
    const sensible = edge("X_LIST_THINGS", "X_GET_THING", "thing_id");
    const bogus = edge("X_UPDATE_THING", "X_LIST_THINGS", "parent_id");
    const back = edge("X_GET_THING", "X_UPDATE_THING", "thing_id");
    const { edges: kept, removed } = removeCycles([sensible, bogus, back]);
    expect(removed).toEqual([bogus]);
    expect(kept).toEqual([sensible, back]);
    // Same answer whichever order the edges arrive in.
    expect(removeCycles([back, bogus, sensible]).removed).toEqual([bogus]);
  });

  test("between two read tools, keeps the list producer and drops the get that only echoes a foreign key", () => {
    const real = edge("X_LIST_RUNS", "X_GET_RUN", "run_id");
    const foreignKey = edge("X_GET_RUN", "X_LIST_RUNS", "workflow_id");
    expect(removeCycles([real, foreignKey]).removed).toEqual([foreignKey]);
    expect(removeCycles([foreignKey, real]).removed).toEqual([foreignKey]);
  });

  test("prefers to remove a model-only edge over a schema-backed one", () => {
    const schema = edge("X_LIST_A", "X_GET_B", "p", "schema");
    const llm = edge("X_LIST_B", "X_LIST_A", "q", "llm");
    const closing = edge("X_GET_B", "X_LIST_B", "r", "schema");
    expect(removeCycles([schema, llm, closing]).removed).toEqual([llm]);
  });

  test("removes several independent cycles", () => {
    const edges = [edge("A", "B", "x"), edge("B", "A", "y"), edge("C", "D", "x"), edge("D", "C", "y")];
    const { edges: kept, removed } = removeCycles(edges);
    expect(removed).toHaveLength(2);
    expect(hasCycle(kept)).toBe(false);
  });

  test("is deterministic regardless of input order", () => {
    const edges = [edge("A", "B", "x"), edge("B", "C", "y"), edge("C", "A", "z")];
    const forward = removeCycles(edges).removed.map((e) => e.parameter);
    const reversed = removeCycles([...edges].reverse()).removed.map((e) => e.parameter);
    expect(reversed).toEqual(forward);
  });
});

describe("rankEdges", () => {
  test("prefers agreed edges, then read tools over create tools", () => {
    const ranked = rankEdges([
      edge("X_CREATE_THING", "T", "p", "schema"),
      edge("X_LIST_THING", "T", "p", "llm"),
      edge("X_GET_THING", "T", "p", "both"),
      edge("X_LIST_OTHER", "T", "p", "schema"),
    ]);
    expect(ranked.map((e) => e.sourceTool)).toEqual(["X_GET_THING", "X_LIST_OTHER", "X_CREATE_THING", "X_LIST_THING"]);
  });
});

describe("resolvePlan", () => {
  const chain = [
    edge("GITHUB_CREATE_A_BLOB", "GITHUB_CREATE_A_TREE", "blob_sha"),
    edge("GITHUB_CREATE_A_TREE", "GITHUB_CREATE_A_COMMIT", "tree_sha"),
    edge("GITHUB_CREATE_A_COMMIT", "GITHUB_CREATE_A_REFERENCE", "commit_sha"),
  ];

  test("orders prerequisites before the target", () => {
    const plan = resolvePlan(chain, tools, "GITHUB_CREATE_A_REFERENCE");
    expect(plan.steps.map((s) => s.tool)).toEqual([
      "GITHUB_CREATE_A_BLOB",
      "GITHUB_CREATE_A_TREE",
      "GITHUB_CREATE_A_COMMIT",
      "GITHUB_CREATE_A_REFERENCE",
    ]);
  });

  test("binds each parameter to its producer, and everything else to the user", () => {
    const last = resolvePlan(chain, tools, "GITHUB_CREATE_A_REFERENCE").steps.at(-1)!;
    expect(last.bindings.find((b) => b.parameter === "commit_sha")?.source).toBe("GITHUB_CREATE_A_COMMIT");
    expect(last.bindings.filter((b) => b.source === "user").map((b) => b.parameter)).toEqual(["owner", "repo", "ref"]);
  });

  test("a tool with no prerequisites is a single step", () => {
    const plan = resolvePlan(chain, tools, "GOOGLESUPER_LIST_CALENDARS");
    expect(plan.steps).toHaveLength(1);
  });

  test("lists alternative producers and picks the best-ranked one", () => {
    const edges = [
      edge("GITHUB_LIST_ISSUES", "GITHUB_GET_AN_ISSUE", "issue_number", "llm"),
      edge("GITHUB_CREATE_A_BLOB", "GITHUB_GET_AN_ISSUE", "issue_number", "both"),
    ];
    const binding = resolvePlan(edges, tools, "GITHUB_GET_AN_ISSUE").steps.at(-1)!.bindings.find((b) => b.parameter === "issue_number")!;
    expect(binding.source).toBe("GITHUB_CREATE_A_BLOB");
    expect(binding.alternatives).toEqual(["GITHUB_LIST_ISSUES"]);
  });

  test("terminates on cyclic input and asks the user instead", () => {
    const a = tool("T_A", "A", "t", { b_id: "string" });
    const b = tool("T_B", "B", "t", { a_id: "string" });
    const plan = resolvePlan([edge("T_B", "T_A", "b_id"), edge("T_A", "T_B", "a_id")], [a, b], "T_A");
    expect(plan.steps.map((s) => s.tool)).toEqual(["T_B", "T_A"]);
    expect(plan.steps[0]!.bindings[0]).toMatchObject({ parameter: "a_id", source: "user" });
  });

  test("rejects unknown tools", () => {
    expect(() => resolvePlan(chain, tools, "NOPE")).toThrow("unknown tool");
  });
});

describe("graphStats", () => {
  test("reports coverage, evidence mix and the longest chain", () => {
    const edges = [
      edge("A", "B", "x", "schema"),
      edge("B", "C", "y", "llm"),
      edge("C", "D", "z", "both"),
      edge("A", "D", "w", "schema"),
    ];
    expect(graphStats(edges, tools)).toEqual({
      tools: tools.length,
      toolsInGraph: 4,
      edges: 4,
      byEvidence: { schema: 2, llm: 1, both: 1 },
      longestChain: 4,
    });
  });

  test("handles an empty graph", () => {
    expect(graphStats([], tools).longestChain).toBe(0);
  });
});
