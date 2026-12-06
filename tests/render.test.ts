import { describe, expect, test } from "bun:test";
import { renderGraphHTML, safeJson, VIS_NETWORK_SRC } from "../src/render.ts";
import type { Edge } from "../src/types.ts";
import { tool, tools } from "./fixtures.ts";

const edges: Edge[] = [
  { sourceTool: "GITHUB_CREATE_A_BLOB", targetTool: "GITHUB_CREATE_A_TREE", parameter: "blob_sha", reason: "needs the blob", evidence: "schema" },
  { sourceTool: "GOOGLESUPER_LIST_ACL_RULES", targetTool: "GOOGLESUPER_GET_ACL_RULE", parameter: "rule_id", reason: "needs the rule", evidence: "llm" },
];

/** Pull the embedded DATA object back out of the generated page. */
function embeddedData(html: string) {
  const match = /var DATA = (.*);\n/.exec(html);
  return JSON.parse(match![1]!);
}

describe("renderGraphHTML", () => {
  const html = renderGraphHTML(edges, tools);
  const data = embeddedData(html);

  test("groups nodes by toolkit, so GitHub and Google tools get different colours", () => {
    const groups = new Map<string, string>(data.nodes.map((n: any) => [n.id, n.group]));
    expect(groups.get("GITHUB_CREATE_A_BLOB")).toBe("github");
    expect(groups.get("GOOGLESUPER_GET_ACL_RULE")).toBe("googlesuper");
    expect(data.colours.github).not.toBe(data.colours.googlesuper);
  });

  test("labels nodes with display names and carries the slug in the tooltip", () => {
    const node = data.nodes.find((n: any) => n.id === "GITHUB_CREATE_A_TREE");
    expect(node.label).toBe("Create a tree");
    expect(node.tip).toContain("GITHUB_CREATE_A_TREE");
  });

  test("includes the parameter and evidence on every edge", () => {
    expect(data.links).toHaveLength(2);
    expect(data.links[0]).toMatchObject({ parameter: "blob_sha", evidence: "schema" });
    expect(data.stats).toEqual({ tools: tools.length, nodes: 4, edges: 2 });
  });

  test("pins the vis-network version and allows overriding the source", () => {
    expect(html).toContain(VIS_NETWORK_SRC);
    expect(VIS_NETWORK_SRC).toMatch(/vis-network@\d+\.\d+\.\d+/);
    expect(renderGraphHTML(edges, tools, { visSrc: "./vis.js" })).toContain('src="./vis.js"');
  });

  test("the embedded page script is valid JavaScript", () => {
    const script = /<script>\n([\s\S]*)<\/script>\s*<\/body>/.exec(html)![1]!;
    expect(() => new Function(script)).not.toThrow();
  });

  test("unknown tools still render, in a neutral group", () => {
    const orphan = embeddedData(renderGraphHTML([{ ...edges[0]!, sourceTool: "MYSTERY_TOOL" }], tools));
    expect(orphan.nodes.find((n: any) => n.id === "MYSTERY_TOOL").group).toBe("unknown");
  });
});

describe("escaping", () => {
  test("data cannot break out of the script element", () => {
    const hostile = [tool("X_EVIL", "</script><img src=x onerror=alert(1)>", "x"), tool("X_OTHER", "Other", "x", { evil_id: "string" })];
    const html = renderGraphHTML([{ sourceTool: "X_EVIL", targetTool: "X_OTHER", parameter: "evil_id", reason: "</script>", evidence: "llm" }], hostile, {
      title: "</title><script>alert(2)</script>",
    });
    expect(html).not.toContain("<img src=x");
    expect(html.match(/<\/script>/g)).toHaveLength(2); // the vis-network tag and the page script, nothing injected
    expect(html).not.toContain("<script>alert(2)");
    expect(embeddedData(html).nodes.find((n: any) => n.id === "X_EVIL").label).toBe("</script><img src=x onerror=alert(1)>");
  });

  test("safeJson escapes angle brackets and JS line separators", () => {
    const encoded = safeJson({ a: "<b>", b: "x" + String.fromCharCode(0x2028) + "y" });
    expect(encoded).not.toContain("<");
    expect(encoded).not.toContain(String.fromCharCode(0x2028));
    expect(JSON.parse(encoded)).toEqual({ a: "<b>", b: "x" + String.fromCharCode(0x2028) + "y" });
  });
});
