import { describe, expect, test } from "bun:test";
import { findCandidates } from "../src/candidates.ts";
import { buildPrompt, inferEdges, parseJsonArray, producerCatalogue } from "../src/infer.ts";
import type { LlmClient } from "../src/llm.ts";
import { tools } from "./fixtures.ts";

const stub = (replies: (string | Error)[]) => {
  const prompts: string[] = [];
  const client: LlmClient = {
    complete: async (prompt) => {
      prompts.push(prompt);
      const reply = replies.shift() ?? '{"edges": []}';
      if (reply instanceof Error) throw reply;
      return reply;
    },
  };
  return { client, prompts };
};

describe("parseJsonArray", () => {
  test("parses a bare array", () => {
    expect(parseJsonArray('[{"a":1}]')).toEqual([{ a: 1 }]);
  });

  test("tolerates code fences and surrounding prose", () => {
    expect(parseJsonArray('Sure! Here you go:\n```json\n[{"a":1}]\n```\nHope that helps.')).toEqual([{ a: 1 }]);
  });

  test("is not fooled by brackets inside strings", () => {
    expect(parseJsonArray('[{"reason":"needs ] and [ chars"}]')).toEqual([{ reason: "needs ] and [ chars" }]);
  });

  test("finds the array inside an object wrapper", () => {
    expect(parseJsonArray('{"edges":[1,2]}')).toEqual([1, 2]);
  });

  test("throws when there is no array or it is cut off", () => {
    expect(() => parseJsonArray("no json here")).toThrow("no JSON array");
    expect(() => parseJsonArray('[{"a":1}')).toThrow("unterminated");
  });
});

describe("producerCatalogue", () => {
  test("lists read and create tools of one toolkit, never destructive ones", () => {
    const slugs = producerCatalogue(tools, "github").map((t) => t.slug);
    expect(slugs).toContain("GITHUB_LIST_ISSUES");
    expect(slugs).toContain("GITHUB_CREATE_A_BLOB");
    expect(slugs).not.toContain("GITHUB_DELETE_ISSUE_LABEL");
    expect(slugs).not.toContain("GITHUB_UPDATE_AN_ISSUE");
    expect(slugs.some((s) => s.startsWith("GOOGLESUPER"))).toBe(false);
  });
});

describe("buildPrompt", () => {
  const github = tools.filter((t) => t.slug === "GITHUB_UPDATE_AN_ISSUE");
  const prompt = buildPrompt(github, findCandidates(tools), producerCatalogue(tools, "github"));

  test("shows the consumer's identifier-like inputs with suggested producers", () => {
    expect(prompt).toContain("GITHUB_UPDATE_AN_ISSUE");
    expect(prompt).toContain('"issue_number": "integer"');
    expect(prompt).toContain("GITHUB_LIST_ISSUES");
    expect(prompt).not.toContain('"owner": "string"');
  });

  test("tells the model to use exact slugs and answer with JSON only", () => {
    expect(prompt).toContain("Use tool slugs exactly as written");
    expect(prompt).toContain("ONLY a JSON object");
  });
});

describe("inferEdges", () => {
  const edge = { sourceTool: "GITHUB_CREATE_A_BLOB", targetTool: "GITHUB_CREATE_A_TREE", parameter: "blob_sha", reason: "r" };

  test("asks once per toolkit batch and collects the edges", async () => {
    const { client, prompts } = stub([JSON.stringify({ edges: [edge] }), '{"edges": []}']);
    const result = await inferEdges({ client, retryDelayMs: 0, tools, candidates: findCandidates(tools) });
    expect(prompts).toHaveLength(2); // one batch per toolkit
    expect(result).toEqual({ edges: [edge], failedBatches: 0 });
  });

  test("still accepts a bare array reply", async () => {
    const { client } = stub([JSON.stringify([edge]), "[]"]);
    const result = await inferEdges({ client, retryDelayMs: 0, tools, candidates: [] });
    expect(result.edges).toEqual([edge]);
  });

  test("splits large toolkits into batches", async () => {
    const { client, prompts } = stub([]);
    await inferEdges({ client, retryDelayMs: 0, tools, candidates: [], batchSize: 2 });
    expect(prompts.length).toBeGreaterThan(2);
  });

  test("retries a batch once after an unparseable reply", async () => {
    const { client, prompts } = stub(["I cannot do that", JSON.stringify([edge]), "[]"]);
    const result = await inferEdges({ client, retryDelayMs: 0, tools, candidates: [] });
    expect(prompts).toHaveLength(3);
    expect(result.edges).toEqual([edge]);
    expect(result.failedBatches).toBe(0);
  });

  test("counts a batch as failed after two bad attempts and carries on", async () => {
    const quiet = console.error;
    console.error = () => {};
    try {
      const { client } = stub(["nope", new Error("503"), "[]"]);
      const result = await inferEdges({ client, retryDelayMs: 0, tools, candidates: [] });
      expect(result.failedBatches).toBe(1);
    } finally {
      console.error = quiet;
    }
  });
});
