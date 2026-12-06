import { describe, expect, test } from "bun:test";
import type { ChatClient } from "../src/infer.ts";
import { buildEdges } from "../src/pipeline.ts";
import { findBackEdges } from "../src/graph.ts";
import { tools } from "./fixtures.ts";

/** Answers the first request with `reply` and every later request (other toolkits' batches) with an empty list. */
const clientReplying = (reply: unknown[]): ChatClient => {
  let first = true;
  return {
    chat: {
      completions: {
        create: async () => {
          const content = JSON.stringify(first ? reply : []);
          first = false;
          return { choices: [{ message: { content } }] };
        },
      },
    },
  };
};

describe("buildEdges without a model", () => {
  test("builds a graph from schema matching alone", async () => {
    const { edges, dropped, stats } = await buildEdges({ tools });
    expect(dropped).toEqual([]);
    expect(edges.every((e) => e.evidence === "schema")).toBe(true);
    expect(edges).toContainEqual(
      expect.objectContaining({ sourceTool: "GITHUB_CREATE_A_TREE", targetTool: "GITHUB_CREATE_A_COMMIT", parameter: "tree_sha" }),
    );
    expect(stats.edges).toBe(edges.length);
    expect(findBackEdges(edges).size).toBe(0);
  });

  test("is deterministic", async () => {
    expect(await buildEdges({ tools })).toEqual(await buildEdges({ tools }));
  });
});

describe("buildEdges with a model", () => {
  const agrees = {
    sourceTool: "GITHUB_CREATE_A_TREE",
    targetTool: "GITHUB_CREATE_A_COMMIT",
    parameter: "tree_sha",
    reason: "A commit points at a tree",
  };

  test("marks edges both methods found, and drops invented ones", async () => {
    const hallucinated = { sourceTool: "GITHUB_MAKE_COFFEE", targetTool: "GITHUB_CREATE_A_COMMIT", parameter: "tree_sha", reason: "?" };
    const wrongParam = { ...agrees, parameter: "branch_name" };
    const { edges, dropped } = await buildEdges({ tools, client: clientReplying([agrees, hallucinated, wrongParam]), model: "m" });

    const merged = edges.find((e) => e.targetTool === "GITHUB_CREATE_A_COMMIT" && e.parameter === "tree_sha");
    expect(merged).toMatchObject({ evidence: "both", reason: "A commit points at a tree" });
    expect(dropped.map((d) => d.reason).sort()).toEqual(["unknown_parameter", "unknown_source"]);
  });

  test("keeps model-only edges that pass validation", async () => {
    const semantic = { sourceTool: "GITHUB_LIST_ISSUES", targetTool: "GITHUB_GET_AN_ISSUE", parameter: "repo", reason: "same repo" };
    const { edges } = await buildEdges({ tools, client: clientReplying([semantic]), model: "m" });
    expect(edges).toContainEqual(expect.objectContaining({ ...semantic, evidence: "llm" }));
  });

  test("removes model edges that would create a cycle", async () => {
    const backwards = { sourceTool: "GITHUB_CREATE_A_REFERENCE", targetTool: "GITHUB_CREATE_A_BLOB", parameter: "content", reason: "bad" };
    const { edges, dropped } = await buildEdges({ tools, client: clientReplying([backwards]), model: "m" });
    expect(findBackEdges(edges).size).toBe(0);
    expect(dropped.some((d) => d.reason === "creates_cycle")).toBe(true);
  });
});
