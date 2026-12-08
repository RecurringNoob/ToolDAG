import { describe, expect, test } from "bun:test";
import { affinity, findCandidates, isDestructive, isIdLike, schemaEdges, singular, splitParam, verbRank } from "../src/candidates.ts";
import type { ToolInfo } from "../src/types.ts";
import { tool, tools } from "./fixtures.ts";

const forParam = (target: string, parameter: string, opts = {}) =>
  findCandidates(tools, opts).find((c) => c.target === target && c.parameter === parameter);

describe("splitParam", () => {
  test.each([
    ["calendar_id", { noun: "calendar", suffix: "id" }],
    ["media_item_ids", { noun: "media_item", suffix: "id" }],
    ["issue_number", { noun: "issue", suffix: "number" }],
    ["threadId", { noun: "thread", suffix: "id" }],
    ["tree_sha", { noun: "tree", suffix: "sha" }],
    ["id", { noun: "", suffix: "id" }],
  ])("%s", (param, expected) => {
    expect(splitParam(param)).toEqual(expected);
  });

  test("free-form parameters are not identifier-like", () => {
    for (const p of ["owner", "repo", "message", "query", "title", "valid"]) expect(isIdLike(p)).toBe(false);
  });
});

describe("producer heuristics", () => {
  test("destructive tools are recognised", () => {
    expect(isDestructive("GITHUB_DELETE_ISSUE_LABEL")).toBe(true);
    expect(isDestructive("GITHUB_LIST_ISSUES")).toBe(false);
  });

  test("read tools rank before create tools before everything else", () => {
    expect(verbRank("X_LIST_Y")).toBeLessThan(verbRank("X_CREATE_Y"));
    expect(verbRank("X_CREATE_Y")).toBeLessThan(verbRank("X_UPDATE_Y"));
  });
});

describe("findCandidates", () => {
  test("matches `<noun>_number` to tools that return `number` for that noun", () => {
    const found = forParam("GITHUB_UPDATE_AN_ISSUE", "issue_number")!;
    expect(found.candidates).toEqual([{ producer: "GITHUB_LIST_ISSUES", field: "items[].number", strength: "noun" }]);
  });

  test("a tool that already requires the value only echoes it, so it is not a producer", () => {
    // Get and Update an issue both take and return `issue_number`; neither should feed the other.
    const producers = (target: string) => forParam(target, "issue_number")!.candidates.map((c) => c.producer);
    expect(producers("GITHUB_GET_AN_ISSUE")).not.toContain("GITHUB_UPDATE_AN_ISSUE");
    expect(producers("GITHUB_UPDATE_AN_ISSUE")).not.toContain("GITHUB_GET_AN_ISSUE");
  });

  test("never offers destructive tools or the tool itself", () => {
    const all = findCandidates(tools).flatMap((c) => c.candidates.map((x) => ({ target: c.target, producer: x.producer })));
    expect(all.some((x) => x.producer === "GITHUB_DELETE_ISSUE_LABEL")).toBe(false);
    expect(all.some((x) => x.producer === x.target)).toBe(false);
  });

  test("walks the git data chain one link at a time", () => {
    expect(forParam("GITHUB_CREATE_A_TREE", "blob_sha")!.candidates[0]?.producer).toBe("GITHUB_CREATE_A_BLOB");
    expect(forParam("GITHUB_CREATE_A_COMMIT", "tree_sha")!.candidates[0]?.producer).toBe("GITHUB_CREATE_A_TREE");
    expect(forParam("GITHUB_CREATE_A_REFERENCE", "commit_sha")!.candidates[0]?.producer).toBe("GITHUB_CREATE_A_COMMIT");
  });

  test("distinguishes calendar ids from rule ids by the producer's noun", () => {
    expect(forParam("GOOGLESUPER_GET_ACL_RULE", "calendar_id")!.candidates.map((c) => c.producer)).toEqual(["GOOGLESUPER_LIST_CALENDARS"]);
    expect(forParam("GOOGLESUPER_GET_ACL_RULE", "rule_id")!.candidates.map((c) => c.producer)).toEqual(["GOOGLESUPER_LIST_ACL_RULES"]);
  });

  test("an exact field-name match is reported as exact", () => {
    const found = forParam("GOOGLESUPER_GMAIL_REPLY_TO_THREAD", "thread_id")!;
    expect(found.candidates[0]).toEqual({ producer: "GOOGLESUPER_GMAIL_LIST_THREADS", field: "threads[].threadId", strength: "exact" });
  });

  test("user-supplied values never get candidates", () => {
    expect(forParam("GITHUB_GET_AN_ISSUE", "owner")).toBeUndefined();
    expect(forParam("GITHUB_CREATE_A_COMMIT", "message")).toBeUndefined();
  });

  test("cross-toolkit matches are off by default and available on request", () => {
    const withForeignConsumer = [...tools, tool("GITHUB_SHARE_CALENDAR", "Share calendar", "github", { calendar_id: "string" })];
    const find = (opts = {}) => findCandidates(withForeignConsumer, opts).find((c) => c.target === "GITHUB_SHARE_CALENDAR");
    expect(find()).toBeUndefined();
    expect(find({ crossToolkit: true })!.candidates[0]?.producer).toBe("GOOGLESUPER_LIST_CALENDARS");
  });

  test("a bare `id` parameter is too ambiguous to match", () => {
    const ambiguous = [tool("A_LIST", "List", "a", {}, ["id"]), tool("A_GET", "Get", "a", { id: "string" })];
    expect(findCandidates(ambiguous)).toEqual([]);
  });

  test("topK limits candidates per parameter", () => {
    expect(forParam("GITHUB_UPDATE_AN_ISSUE", "issue_number", { topK: 1 })!.candidates).toHaveLength(1);
  });
});

describe("schemaEdges", () => {
  const edges = schemaEdges(findCandidates(tools));

  test("emits schema-evidence edges with a reason that names the field", () => {
    const edge = edges.find((e) => e.targetTool === "GOOGLESUPER_GMAIL_REPLY_TO_THREAD");
    expect(edge).toMatchObject({ sourceTool: "GOOGLESUPER_GMAIL_LIST_THREADS", parameter: "thread_id", evidence: "schema" });
    expect(edge?.reason).toContain("threads[].threadId");
  });

  test("keeps at most two noun-level candidates when there is no exact match", () => {
    const many = [
      tool("K_LIST_WIDGETS", "List widgets", "k", {}, ["items[].id"]),
      tool("K_SEARCH_WIDGETS", "Search widgets", "k", {}, ["results[].id"]),
      tool("K_CREATE_WIDGET", "Create widget", "k", {}, ["id"]),
      tool("K_GET_WIDGET", "Get widget", "k", { widget_id: "string" }),
    ];
    const noun = schemaEdges(findCandidates(many));
    expect(noun.map((e) => e.sourceTool)).toEqual(["K_LIST_WIDGETS", "K_SEARCH_WIDGETS"]);
  });
});

/** A tool with the names of the response schemas it returns, as the OpenAPI reader records them. */
const returning = (resources: string[], ...args: Parameters<typeof tool>): ToolInfo => ({ ...tool(...args), resources });

describe("singular", () => {
  test.each([
    ["COMMENTS", "COMMENT"],
    ["STATUSES", "STATUS"],
    ["STATUS", "STATUS"],
    ["BRANCHES", "BRANCH"],
    ["CLASSES", "CLASS"],
    ["REPOSITORIES", "REPOSITORY"],
    ["RELEASES", "RELEASE"],
    ["RESPONSES", "RESPONSE"],
    ["ISSUES", "ISSUE"],
    ["ACCESS", "ACCESS"],
    ["REF", "REF"],
  ])("%s -> %s", (word, expected) => {
    expect(singular(word)).toBe(expected);
  });

  test("a plural and its singular always compare equal", () => {
    expect(affinity("repos/list-deployment-statuses", "repos/get-deployment-status")).toBe(1);
  });
});

describe("producers that tie on name similarity", () => {
  // Names mirror Google Calendar: `calendarList.insert` sorts before `calendars.insert`, which used to decide the tie.
  const calendar = [
    returning(["CalendarListEntry"], "cal.calendarList.insert", "Insert", "k", {}, ["id", "summary"]),
    returning(["Calendar"], "cal.calendars.insert", "Insert", "k", {}, ["id", "summary"]),
    returning(["CalendarList", "CalendarListEntry"], "cal.calendarList.list", "List", "k", {}, ["items[].id"]),
    tool("cal.calendars.get", "Get", "k", { calendarId: "string" }),
  ];

  test("a producer whose response is the noun outranks one that only mentions it", () => {
    const found = findCandidates(calendar).find((c) => c.target === "cal.calendars.get")!;
    expect(found.candidates[0]?.producer).toBe("cal.calendars.insert");
  });

  test("so the producer that creates the calendar is kept, and the one that needs an existing id is not", () => {
    const sources = schemaEdges(findCandidates(calendar)).map((e) => e.sourceTool);
    expect(sources.sort()).toEqual(["cal.calendarList.list", "cal.calendars.insert"]);
  });

  test("the resource tiebreak never overrides a closer match on the tool's own name", () => {
    // `Status` is exactly the noun, but the deployment-status lister is about the same thing as the consumer.
    const github = [
      returning(["Status"], "repos/create-commit-status", "Create a commit status", "g", { sha: "string" }, ["id", "state"]),
      returning(["DeploymentStatus"], "repos/list-deployment-statuses", "List deployment statuses", "g", {}, ["items[].id"]),
      tool("repos/get-deployment-status", "Get a deployment status", "g", { status_id: "integer" }),
    ];
    const found = findCandidates(github).find((c) => c.target === "repos/get-deployment-status")!;
    expect(found.candidates[0]?.producer).toBe("repos/list-deployment-statuses");
  });
});
