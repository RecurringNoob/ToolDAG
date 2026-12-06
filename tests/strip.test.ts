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
      successful: { type: "boolean" },
      error: { type: "string" },
      data: {
        type: "object",
        properties: {
          items: { type: "array", items: { type: "object", properties: { number: { type: "integer" }, user: { type: "object", properties: { login: { type: "string" } } } } } },
          total: { type: "integer" },
        },
      },
    },
  },
};

describe("flattenOutputs", () => {
  test("unwraps the data envelope, skips envelope fields and marks arrays", () => {
    expect(flattenOutputs(raw.outputParameters)).toEqual(["items[].number", "items[].user.login", "total"]);
  });

  test("returns an empty list when there is no schema", () => {
    expect(flattenOutputs(undefined)).toEqual([]);
  });
});

describe("stripTool", () => {
  test("reads inputParameters (the SDK field name) and splits required from optional", () => {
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

  test("derives the toolkit from the slug when the SDK omits it", () => {
    expect(stripTool({ slug: "SLACK_SEND_MESSAGE" })!.toolkit).toBe("slack");
  });

  test("returns null for a tool with no identifier", () => {
    expect(stripTool({ description: "orphan" })).toBeNull();
  });
});

describe("stripTools", () => {
  test("skips deprecated tools and duplicate slugs", () => {
    const tools = stripTools([raw, { ...raw }, { ...raw, slug: "OLD", isDeprecated: true }, { ...raw, slug: "NEW" }]);
    expect(tools.map((t) => t.slug)).toEqual(["GITHUB_LIST_ISSUES", "NEW"]);
  });
});
