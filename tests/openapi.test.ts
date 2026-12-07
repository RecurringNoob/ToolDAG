import { describe, expect, test } from "bun:test";
import { loadSpec, openApiToRawTools, parseSpec } from "../src/openapi.ts";
import { buildEdges } from "../src/pipeline.ts";
import { stripTools } from "../src/strip.ts";
import { resolvePlan } from "../src/graph.ts";

/** A small, hand-written spec shaped like a real API: $ref, allOf, a list wrapper, a bare-array list, and a request body. */
const spec = {
  openapi: "3.0.3",
  info: { title: "Pet Store" },
  paths: {
    "/owners": {
      get: {
        operationId: "owners/list",
        summary: "List owners",
        responses: { "200": { content: { "application/json": { schema: { type: "array", items: { $ref: "#/components/schemas/Owner" } } } } } },
      },
    },
    "/owners/{owner_id}/pets": {
      parameters: [{ name: "owner_id", in: "path", required: true, schema: { type: "string" } }],
      get: {
        operationId: "pets/list",
        summary: "List pets",
        parameters: [{ name: "limit", in: "query", schema: { type: "integer" } }, { name: "status", in: "query", required: true, schema: { type: "string" } }],
        responses: { "200": { content: { "application/json": { schema: { $ref: "#/components/schemas/PetPage" } } } } },
      },
      post: {
        operationId: "pets/create",
        summary: "Create a pet",
        requestBody: { content: { "application/json": { schema: { $ref: "#/components/schemas/NewPet" } } } },
        responses: { "201": { content: { "application/json": { schema: { $ref: "#/components/schemas/Pet" } } } } },
      },
    },
    "/owners/{owner_id}/pets/{pet_id}": {
      parameters: [
        { name: "owner_id", in: "path", required: true, schema: { type: "string" } },
        { name: "pet_id", in: "path", required: true, schema: { type: "integer" } },
      ],
      get: { operationId: "pets/get", summary: "Get a pet", responses: { "200": { content: { "application/json": { schema: { $ref: "#/components/schemas/Pet" } } } } } },
      delete: { operationId: "pets/delete", summary: "Delete a pet", responses: { "204": { description: "gone" } } },
    },
    "/legacy": { get: { summary: "Old thing", deprecated: true, responses: { "200": { description: "ok" } } } },
    "/no-id": { get: { responses: { "200": { description: "ok" } } } },
  },
  components: {
    schemas: {
      Owner: { type: "object", properties: { id: { type: "string" }, name: { type: "string" } } },
      Animal: { type: "object", required: ["name"], properties: { name: { type: "string" }, species: { type: "string" } } },
      Pet: {
        allOf: [{ $ref: "#/components/schemas/Animal" }, { type: "object", properties: { id: { type: "integer" }, owner: { $ref: "#/components/schemas/Owner" } } }],
      },
      NewPet: { allOf: [{ $ref: "#/components/schemas/Animal" }], required: ["species"], properties: { nickname: { type: ["string", "null"] } } },
      PetPage: { type: "object", properties: { pets: { type: "array", items: { $ref: "#/components/schemas/Pet" } }, next: { type: "string" } } },
      Node: { type: "object", properties: { id: { type: "string" }, parent: { $ref: "#/components/schemas/Node" } } },
    },
  },
};

const tools = (s: unknown = spec) => new Map(openApiToRawTools(s, "petstore").map((t) => [t.slug!, t]));

describe("openApiToRawTools: tools", () => {
  test("creates one tool per operation, using operationId as the slug and summary as the name", () => {
    const all = tools();
    expect([...all.keys()].sort()).toEqual(["GET /legacy", "GET /no-id", "owners/list", "pets/create", "pets/delete", "pets/get", "pets/list"]);
    expect(all.get("pets/get")).toMatchObject({ name: "Get a pet", toolkit: { slug: "petstore" } });
  });

  test("falls back to `METHOD /path` when there is no operationId", () => {
    expect(tools().get("GET /no-id")?.name).toBe("GET /no-id");
  });

  test("carries the deprecated flag so stripTools can skip those tools", () => {
    expect(tools().get("GET /legacy")?.isDeprecated).toBe(true);
    expect(stripTools([...tools().values()]).map((t) => t.slug)).not.toContain("GET /legacy");
  });
});

describe("openApiToRawTools: inputs", () => {
  test("path-level and operation-level parameters are both read; path parameters are always required", () => {
    const input = tools().get("pets/list")!.inputParameters!;
    expect(input.required?.sort()).toEqual(["owner_id", "status"]);
    expect(Object.keys(input.properties!).sort()).toEqual(["limit", "owner_id", "status"]);
    expect(input.properties!.owner_id).toEqual({ type: "string" });
  });

  test("query parameters are required only when marked so", () => {
    const input = tools().get("pets/list")!.inputParameters!;
    expect(input.required).toContain("status");
    expect(input.required).not.toContain("limit");
  });

  test("request body fields join the inputs, merging allOf and honouring `required` from every part", () => {
    const input = tools().get("pets/create")!.inputParameters!;
    expect(Object.keys(input.properties!).sort()).toEqual(["name", "nickname", "owner_id", "species"]);
    expect(input.required?.sort()).toEqual(["name", "owner_id", "species"]);
  });

  test("nullable types (OpenAPI 3.1) resolve to the real type", () => {
    expect(tools().get("pets/create")!.inputParameters!.properties!.nickname).toEqual({ type: "string" });
  });
});

describe("openApiToRawTools: outputs", () => {
  test("a bare array response is exposed as `items`, like Google's list endpoints", () => {
    const stripped = stripTools([tools().get("owners/list")!])[0]!;
    expect(stripped.outputs).toEqual(["items[].id", "items[].name"]);
  });

  test("a wrapped list keeps its own field name", () => {
    const outputs = stripTools([tools().get("pets/list")!])[0]!.outputs;
    expect(outputs).toContain("pets[].id");
    expect(outputs).toContain("next");
  });

  test("$ref and allOf are resolved, and the item's own fields come before nested resources", () => {
    const outputs = stripTools([tools().get("pets/get")!])[0]!.outputs;
    expect(outputs.slice(0, 3).sort()).toEqual(["id", "name", "species"]);
    expect(outputs.slice(3).sort()).toEqual(["owner.id", "owner.name"]);
  });

  test("a tool with no JSON response has no outputs", () => {
    expect(stripTools([tools().get("pets/delete")!])[0]!.outputs).toEqual([]);
  });

  test("records the response schema names as the resource a tool returns", () => {
    expect(tools().get("pets/get")!.resources).toEqual(["Pet"]);
    expect(tools().get("owners/list")!.resources).toEqual(["Owner"]);
    expect(tools().get("pets/list")!.resources).toEqual(["PetPage", "Pet"]);
  });

  test("self-referencing schemas terminate", () => {
    const loop = {
      openapi: "3.0.0",
      paths: { "/n": { get: { operationId: "node/get", responses: { "200": { content: { "application/json": { schema: { $ref: "#/components/schemas/Node" } } } } } } } },
      components: spec.components,
    };
    const outputs = stripTools([...tools(loop).values()])[0]!.outputs;
    expect(outputs).toContain("id");
    expect(outputs.length).toBeLessThan(60);
  });

  test("an unresolvable $ref is ignored rather than crashing", () => {
    const broken = { openapi: "3.0.0", paths: { "/x": { get: { operationId: "x", responses: { "200": { content: { "application/json": { schema: { $ref: "#/components/schemas/Missing" } } } } } } } } };
    expect(() => openApiToRawTools(broken, "t")).not.toThrow();
  });
});

describe("parseSpec", () => {
  test("accepts JSON and YAML", () => {
    expect(parseSpec(JSON.stringify(spec)).info.title).toBe("Pet Store");
    expect(parseSpec("openapi: 3.0.0\ninfo:\n  title: Y\npaths: {}\n").info.title).toBe("Y");
  });

  test("rejects Swagger 2.0 with a clear message, and documents with no paths", () => {
    expect(() => parseSpec('{"swagger":"2.0","paths":{}}')).toThrow("Swagger 2.0");
    expect(() => parseSpec('{"openapi":"3.0.0"}')).toThrow("no `paths`");
    expect(() => parseSpec("just text")).toThrow();
  });
});

describe("loadSpec", () => {
  test("reports which file was bad", async () => {
    await expect(loadSpec("/definitely/not/here.yaml")).rejects.toThrow();
    const file = `${import.meta.dir}/fixtures.ts`;
    await expect(loadSpec(file)).rejects.toThrow(file);
  });
});

describe("spec to graph, end to end", () => {
  const info = stripTools(openApiToRawTools(spec, "petstore"));

  test("links each id-like input to the tool that returns it", async () => {
    const { edges } = await buildEdges({ tools: info });
    const find = (target: string, parameter: string) => edges.filter((e) => e.targetTool === target && e.parameter === parameter).map((e) => e.sourceTool);
    expect(find("pets/get", "owner_id")).toEqual(["owners/list"]);
    expect(find("pets/get", "pet_id")).toContain("pets/list");
    expect(find("pets/list", "owner_id")).toEqual(["owners/list"]);
  });

  test("never makes a delete tool a source, and `plan` walks the chain", async () => {
    const { edges } = await buildEdges({ tools: info });
    expect(edges.some((e) => e.sourceTool === "pets/delete")).toBe(false);
    const plan = resolvePlan(edges, info, "pets/delete");
    expect(plan.steps.map((s) => s.tool)).toEqual(["owners/list", "pets/list", "pets/delete"]);
  });
});
