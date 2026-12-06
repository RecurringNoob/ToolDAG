import { describe, expect, test } from "bun:test";
import { connectGemini, createGeminiClient, DEFAULT_GEMINI_MODEL, EDGE_RESPONSE_SCHEMA, type GeminiModels } from "../src/llm.ts";
import { inferEdges, parseJsonArray } from "../src/infer.ts";
import { EdgeSchema } from "../src/types.ts";
import { tools } from "./fixtures.ts";

const recording = (text: string | undefined) => {
  const calls: Parameters<GeminiModels["generateContent"]>[0][] = [];
  const models: GeminiModels = {
    generateContent: async (args) => {
      calls.push(args);
      return { text };
    },
  };
  return { models, calls };
};

describe("createGeminiClient", () => {
  test("sends the model, prompt and a JSON-only response configuration", async () => {
    const { models, calls } = recording('{"edges": []}');
    const client = createGeminiClient({ model: "gemini-test", models });
    expect(await client.complete("hello")).toBe('{"edges": []}');
    expect(calls).toEqual([
      {
        model: "gemini-test",
        contents: "hello",
        config: { responseMimeType: "application/json", responseJsonSchema: EDGE_RESPONSE_SCHEMA },
      },
    ]);
  });

  test("an empty reply becomes an empty string, which the retry logic treats as a failure", async () => {
    const client = createGeminiClient({ model: "m", models: recording(undefined).models });
    expect(await client.complete("x")).toBe("");
    expect(() => parseJsonArray("")).toThrow();
  });

  test("a reply shaped by the schema flows through inference unchanged", async () => {
    const edge = { sourceTool: "GITHUB_CREATE_A_BLOB", targetTool: "GITHUB_CREATE_A_TREE", parameter: "blob_sha", reason: "r" };
    const client = createGeminiClient({ model: "m", models: recording(JSON.stringify({ edges: [edge] })).models });
    const result = await inferEdges({ client, tools, candidates: [], retryDelayMs: 0 });
    expect(result.edges).toContainEqual(edge);
  });
});

describe("EDGE_RESPONSE_SCHEMA", () => {
  test("requires exactly the fields the edge validator reads", () => {
    const item = EDGE_RESPONSE_SCHEMA.properties.edges.items;
    const validatorFields = Object.keys(EdgeSchema.shape).filter((k) => k !== "evidence");
    expect(Object.keys(item.properties).sort()).toEqual([...validatorFields].sort());
    expect([...(item.required as readonly string[])].sort()).toEqual([...validatorFields].sort());
    expect(EDGE_RESPONSE_SCHEMA.required).toEqual(["edges"]);
  });
});

describe("connectGemini", () => {
  test("loads the SDK and builds a client without making a network call", async () => {
    const client = await connectGemini({ apiKey: "test-key", model: DEFAULT_GEMINI_MODEL });
    expect(typeof client.complete).toBe("function");
  });
});
