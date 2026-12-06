import type { ToolInfo } from "../src/types.ts";

/** Build a ToolInfo with sensible defaults. Fixtures here are synthetic and only mimic the shape of real toolkits. */
export function tool(
  slug: string,
  name: string,
  toolkit: string,
  required: Record<string, string> = {},
  outputs: string[] = [],
  optional: string[] = [],
): ToolInfo {
  return { slug, name, toolkit, description: `${name}.`, required, optional, outputs };
}

const str = "string";

export const tools: ToolInfo[] = [
  // GitHub: issues
  tool("GITHUB_LIST_ISSUES", "List issues", "github", { owner: str, repo: str }, ["items[].number", "items[].title"]),
  tool("GITHUB_GET_AN_ISSUE", "Get an issue", "github", { owner: str, repo: str, issue_number: "integer" }, ["number", "title"]),
  tool("GITHUB_UPDATE_AN_ISSUE", "Update an issue", "github", { owner: str, repo: str, issue_number: "integer" }, ["number"], ["title"]),
  // A destructive tool that happens to return a matching field; it must never be offered as a producer.
  tool("GITHUB_DELETE_ISSUE_LABEL", "Delete issue label", "github", { owner: str, repo: str }, ["number"]),

  // GitHub: git data chain
  tool("GITHUB_CREATE_A_BLOB", "Create a blob", "github", { owner: str, repo: str, content: str }, ["sha", "url"]),
  tool("GITHUB_CREATE_A_TREE", "Create a tree", "github", { owner: str, repo: str, blob_sha: str }, ["sha"]),
  tool("GITHUB_CREATE_A_COMMIT", "Create a commit", "github", { owner: str, repo: str, message: str, tree_sha: str }, ["sha"]),
  tool("GITHUB_CREATE_A_REFERENCE", "Create a reference", "github", { owner: str, repo: str, ref: str, commit_sha: str }, ["ref"]),

  // Google Calendar
  tool("GOOGLESUPER_LIST_CALENDARS", "List calendars", "googlesuper", {}, ["items[].id", "items[].summary"]),
  tool("GOOGLESUPER_LIST_ACL_RULES", "List ACL Rules", "googlesuper", { calendar_id: str }, ["items[].id", "items[].role"]),
  tool("GOOGLESUPER_GET_ACL_RULE", "Get ACL Rule", "googlesuper", { calendar_id: str, rule_id: str }, ["id", "role"]),
  tool("GOOGLESUPER_DELETE_ACL_RULE", "Delete ACL Rule", "googlesuper", { calendar_id: str, rule_id: str }),

  // Gmail: a field that matches the parameter name exactly
  tool("GOOGLESUPER_GMAIL_LIST_THREADS", "List Gmail threads", "googlesuper", {}, ["threads[].threadId", "threads[].snippet"]),
  tool("GOOGLESUPER_GMAIL_REPLY_TO_THREAD", "Reply to thread", "googlesuper", { thread_id: str, message_body: str }),
];
