import { describe, expect, test } from "bun:test";
import { flattenOutputs, stripTool, stripTools } from "../src/strip.ts";
import type { RawTool } from "../src/types.ts";

const raw: RawTool = {
  slug: "GITHUB_LIST_ISSUES",
  name: "List issues",
  description: "  Lists   issues\nin a repository.  ",
  toolkit: { slug: "github", name: "GitHub" },
  inputParameters: {
    type: "object",
    properties: { owner: { type: "string" }, repo: { type: "string" }, state: { type: "string" }, page: { type: ["integer", "null"] } },
    required: ["owner", "repo"],
  },
  outputParameters: {
    type: "object",
    properties: {
      items: {
        type: "array",
        items: { type: "object", properties: { user: { type: "object", properties: { login: { type: "string" } } }, number: { type: "integer" } } },
      },
      total: { type: "integer" },
    },
  },
};

describe("flattenOutputs", () => {
  test("lists the shallowest fields first and marks arrays", () => {
    // `number` is declared after `user` but is listed first: an item's own fields come before nested objects.
    expect(flattenOutputs(raw.outputParameters)).toEqual(["total", "items[].number", "items[].user.login"]);
  });

  test("does not special-case fields named `data`, `error` or `successful`", () => {
    const schema = { type: "object", properties: { successful: { type: "boolean" }, error: { type: "string" }, data: { type: "string" } } };
    expect(flattenOutputs(schema)).toEqual(["successful", "error", "data"]);
  });

  test("caps the number of paths but never hides a shallow field behind a deep one", () => {
    const wide = Object.fromEntries(Array.from({ length: 80 }, (_, i) => [`field${i}`, { type: "string" }]));
    const schema = { type: "object", properties: { nested: { type: "object", properties: wide }, id: { type: "integer" } } };
    const paths = flattenOutputs(schema);
    expect(paths).toHaveLength(60);
    expect(paths[0]).toBe("id");
  });

  test("returns an empty list when there is no schema", () => {
    expect(flattenOutputs(undefined)).toEqual([]);
  });
});

describe("stripTool", () => {
  test("splits required from optional inputs and records their types", () => {
    const tool = stripTool(raw)!;
    expect(tool.required).toEqual({ owner: "string", repo: "string" });
    expect(tool.optional).toEqual(["state", "page"]);
  });

  test("uses the slug as the identifier and keeps the display name", () => {
    const tool = stripTool(raw)!;
    expect(tool.slug).toBe("GITHUB_LIST_ISSUES");
    expect(tool.name).toBe("List issues");
    expect(tool.toolkit).toBe("github");
  });

  test("collapses whitespace in descriptions and caps their length", () => {
    expect(stripTool(raw)!.description).toBe("Lists issues in a repository.");
    expect(stripTool({ ...raw, description: "x".repeat(1000) })!.description).toHaveLength(240);
  });

  test("derives the toolkit from the slug when none is given", () => {
    expect(stripTool({ slug: "SLACK_SEND_MESSAGE" })!.toolkit).toBe("slack");
  });

  test("returns null for a tool with no identifier", () => {
    expect(stripTool({ description: "orphan" })).toBeNull();
  });

  test("keeps response schema names only when there are some", () => {
    expect(stripTool({ ...raw, resources: ["AclRule"] })!.resources).toEqual(["AclRule"]);
    expect(stripTool({ ...raw, resources: [] })).not.toHaveProperty("resources");
    expect(stripTool(raw)).not.toHaveProperty("resources");
  });
});

describe("stripTools", () => {
  test("skips deprecated tools and duplicate slugs", () => {
    const tools = stripTools([raw, { ...raw }, { ...raw, slug: "OLD", isDeprecated: true }, { ...raw, slug: "NEW" }]);
    expect(tools.map((t) => t.slug)).toEqual(["GITHUB_LIST_ISSUES", "NEW"]);
  });
});
