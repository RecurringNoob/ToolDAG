import type { Edge, ToolInfo } from "./types.ts";

/**
 * `exact`: a tool about the parameter's noun returns a field with the parameter's name (`thread_id` <- `threadId`).
 * `noun`:  a tool about the noun returns a bare `id`/`number`/`sha` (`issue_number` <- `items[].number`).
 * `field`: a tool about something else happens to return a field with that name, such as a job record
 *          holding a `run_id`. A real link, but rarely where the value should come from, so it ranks last.
 */
export type MatchStrength = "exact" | "noun" | "field";

const STRENGTH_ORDER: Record<MatchStrength, number> = { exact: 0, noun: 1, field: 2 };

export interface Candidate {
  producer: string;
  field: string;
  strength: MatchStrength;
  /** Set when producer and consumer both name a scope (`for-org`, `for-user`) and the scopes differ. */
  scopeMismatch?: true;
}

export interface ParamCandidates {
  target: string;
  parameter: string;
  candidates: Candidate[];
}

export interface CandidateOptions {
  /** Max candidates kept per (target, parameter). */
  topK?: number;
  /** Allow producers from a different toolkit than the consumer. Off by default: cross-toolkit name matches are mostly noise. */
  crossToolkit?: boolean;
}

const ID_SUFFIX = /^(?:(.+?)_)?(ids?|numbers?|sha|key|uuid|slug)$/;
const DESTRUCTIVE = new Set(["DELETE", "REMOVE", "CLEAR", "ABORT", "REVOKE", "CANCEL", "DISABLE", "TRASH"]);
const READ_VERBS = new Set(["LIST", "SEARCH", "FIND", "GET", "FETCH", "QUERY", "RETRIEVE"]);

/** Lowercase and strip everything but letters and digits, so `threadId`, `thread_id` and `Thread-ID` compare equal. */
export const norm = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]/g, "");

const toSnake = (s: string): string => s.replace(/([a-z0-9])([A-Z])/g, "$1_$2").replace(/-/g, "_").toLowerCase();

/** Split `calendar_id` into `{ noun: "calendar", suffix: "id" }`. Returns null for parameters that aren't identifier-like. */
export function splitParam(param: string): { noun: string; suffix: string } | null {
  const m = ID_SUFFIX.exec(toSnake(param));
  if (!m) return null;
  const suffix = (m[2] ?? "").replace(/s$/, "");
  return { noun: m[1] ?? "", suffix };
}

/** Identifier-like parameters are the ones that must come from another tool; free-form values come from the user. */
export const isIdLike = (param: string): boolean => splitParam(param) !== null;

/**
 * Split a tool slug into upper-case words, whatever its convention: `GITHUB_LIST_ISSUES`, `issues/list-for-repo`
 * or `calendar.calendarList.list`.
 */
export function tokens(slug: string): string[] {
  return slug
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((t) => t.toUpperCase());
}

/**
 * The words that say what a tool does. In path-style names (`calendar.calendarList.insert`, `issues/list-for-repo`)
 * only the last segment is the operation; the earlier ones name the resource and must not be read as verbs
 * (`calendarList` is not a "list" tool). Names without separators (`GITHUB_LIST_ISSUES`) are read whole.
 */
function operationWords(slug: string): string[] {
  const segments = slug.split(/[./]/).filter(Boolean);
  return tokens(segments.length > 1 ? segments[segments.length - 1]! : slug);
}

export function isDestructive(slug: string): boolean {
  return operationWords(slug).some((t) => DESTRUCTIVE.has(t));
}

/** 0 for read-style tools, 1 for create-style, 2 for everything else. Lower is a better producer. */
export function verbRank(slug: string): number {
  const words = operationWords(slug);
  if (words.some((t) => READ_VERBS.has(t))) return 0;
  if (words.includes("CREATE") || words.includes("INSERT")) return 1;
  return 2;
}

/** True for tools that enumerate a collection (`list`, `search`, `find`), the canonical place to get ids from. */
export function isCollectionRead(slug: string): boolean {
  return operationWords(slug).some((t) => t === "LIST" || t === "SEARCH" || t === "FIND" || t === "QUERY");
}

const ACTION_WORDS = new Set([...READ_VERBS, ...DESTRUCTIVE, "CREATE", "UPDATE", "PATCH", "SET", "ADD", "INSERT", "WATCH", "STOP", "FOR", "A", "AN", "THE", "OF", "IN", "TO", "BY", "WITH", "FROM", "AND", "ON"]);

/**
 * Fold an upper-case English word to its singular so `COMMENTS`/`COMMENT` and `STATUSES`/`STATUS` compare equal.
 * Only plural endings that are safe to undo are handled; words like `RELEASES` and `RESPONSES` lose just the `S`.
 */
export function singular(word: string): string {
  if (word.length > 4 && word.endsWith("IES")) return `${word.slice(0, -3)}Y`; // REPOSITORIES -> REPOSITORY
  if (/(SS|X|Z|CH|SH)ES$/.test(word) || word.endsWith("TUSES")) return word.slice(0, -2); // BRANCHES, STATUSES
  if (/(SS|US|IS)$/.test(word)) return word; // STATUS, ACCESS, ANALYSIS stay as they are
  return word.endsWith("S") ? word.slice(0, -1) : word;
}

/** The distinguishing words of a tool name: no verbs or filler, plurals folded (`COMMENTS` and `COMMENT` match). */
function subjectWords(slug: string): Set<string> {
  return new Set(tokens(slug).filter((t) => !ACTION_WORDS.has(t)).map(singular));
}

/**
 * What a tool operates on, taken from its name. Empty if it can't be told.
 *
 * Path-style names put the noun in one of two places. `git/create-ref` ends in a verb plus a noun, so the noun is
 * `ref`. `gmail.users.messages.modify` ends in a bare operation, so the noun is the segment before it: `message`.
 */
function ownNoun(slug: string): string {
  const segments = slug.split(/[./]/).filter(Boolean);
  const last = tokens(segments[segments.length - 1] ?? "");
  const lastBeforeScope = last.slice(0, last.includes("FOR") ? last.indexOf("FOR") : last.length);

  if (segments.length > 1 && lastBeforeScope.length > 1) {
    const subject = lastBeforeScope.filter((t) => !ACTION_WORDS.has(t));
    if (subject.length) return singular(subject[subject.length - 1]!).toLowerCase();
  }
  const base = segments.length > 1 ? segments.slice(0, -1).join(".") : slug;
  return [...subjectWords(base)].pop() ?? "";
}

/**
 * Similarity (0 to 1) between the subject words of two tools. A pull request's review comment has far more in
 * common with `pulls/list-review-comments` than with `gists/list-comments`, even though both return a comment `id`.
 * Measured as shared words over all words, so a producer padded with unrelated words
 * (`pull-request-stacks/list`) scores lower than a plain one (`pulls/list`).
 */
export function affinity(a: string, b: string): number {
  const x = subjectWords(a);
  const y = subjectWords(b);
  let shared = 0;
  for (const word of x) if (y.has(word)) shared++;
  const union = x.size + y.size - shared;
  return union === 0 ? 0 : shared / union;
}

/**
 * Split a tool name at its first "for": `get-job` | `workflow-run`. What comes before is what the tool is about;
 * what comes after is the scope it works in (`list-comments-for-repo`, `get-job-for-workflow-run`).
 */
function aboutAndScope(text: string): { about: string; scope: string } {
  const words = tokens(text);
  const cut = words.indexOf("FOR");
  return cut === -1
    ? { about: words.join("").toLowerCase(), scope: "" }
    : { about: words.slice(0, cut).join("").toLowerCase(), scope: words.slice(cut + 1).join("-") };
}

/** A field at the top level of a response or of its list items: `id`, `items[].id`. Nested fields (`user.id`) belong to other resources. */
const SHALLOW_FIELD = /^(?:[^.[\]]+\[\]\.)?[^.[\]]+$/;

const leafOf = (path: string): string => (path.split(".").pop() ?? path).replace(/\[\]$/, "");

/** For every required, identifier-like input, list the tools whose output could supply it. */
export function findCandidates(tools: ToolInfo[], options: CandidateOptions = {}): ParamCandidates[] {
  const topK = options.topK ?? 5;

  const bySlug = new Map(tools.map((t) => [t.slug, t]));
  const byLeaf = new Map<string, { tool: ToolInfo; path: string }[]>();
  for (const tool of tools) {
    for (const path of tool.outputs) {
      const key = norm(leafOf(path));
      const list = byLeaf.get(key) ?? [];
      list.push({ tool, path });
      byLeaf.set(key, list);
    }
  }

  const results: ParamCandidates[] = [];
  for (const target of tools) {
    for (const parameter of Object.keys(target.required)) {
      const split = splitParam(parameter);
      if (!split) continue;

      const found = new Map<string, Candidate>();
      const targetScope = aboutAndScope(target.slug).scope;
      const consider = (tool: ToolInfo, path: string, strength: MatchStrength) => {
        if (tool.slug === target.slug || isDestructive(tool.slug)) return;
        if (!options.crossToolkit && tool.toolkit !== target.toolkit) return;
        // A tool that itself requires this value only echoes it back (Get/Update an issue both take and return
        // `issue_number`), so it cannot be where the value comes from.
        if (Object.keys(tool.required).some((p) => norm(p) === norm(parameter))) return;
        const existing = found.get(tool.slug);
        if (existing && STRENGTH_ORDER[existing.strength] <= STRENGTH_ORDER[strength]) return;
        const producerScope = aboutAndScope(tool.slug).scope;
        const mismatch = !!producerScope && !!targetScope && producerScope !== targetScope;
        found.set(tool.slug, { producer: tool.slug, field: path, strength, ...(mismatch ? { scopeMismatch: true as const } : {}) });
      };

      // A bare `id` or `number` identifies whatever the consumer operates on (`GET users/{userId}/messages/{id}`),
      // so its noun comes from the tool's own name. It can't be matched by field name alone: every response has an `id`.
      const bare = !split.noun;
      const noun = norm(bare ? ownNoun(target.slug) : split.noun);
      if (noun) {
        const isAbout = (t: ToolInfo) =>
          aboutAndScope(t.slug).about.includes(noun) ||
          aboutAndScope(t.name).about.includes(noun) ||
          !!t.resources?.some((r) => norm(r).includes(noun));

        if (!bare) for (const hit of byLeaf.get(norm(parameter)) ?? []) consider(hit.tool, hit.path, isAbout(hit.tool) ? "exact" : "field");
        for (const hit of byLeaf.get(split.suffix) ?? []) {
          if (SHALLOW_FIELD.test(hit.path) && isAbout(hit.tool)) consider(hit.tool, hit.path, "noun");
        }
      }

      // Prefer a producer you could actually call: one whose own required inputs are all inputs the consumer
      // already has, so nothing extra must be asked of the user first.
      const have = new Set(Object.keys(target.required).map(norm));
      const extraInputs = (slug: string) => Object.keys(bySlug.get(slug)?.required ?? {}).filter((p) => !have.has(norm(p))).length;

      // A producer whose response *is* the noun (`Calendar` for `calendarId`) beats one whose response merely mentions it
      // (`CalendarListEntry`, which `calendarList.insert` returns for a calendar the caller must already know the id of).
      const returnsNoun = (slug: string) => !!noun && !!bySlug.get(slug)?.resources?.some((r) => norm(r) === noun);

      const ranked = [...found.values()].sort(
        (a, b) =>
          STRENGTH_ORDER[a.strength] - STRENGTH_ORDER[b.strength] ||
          Number(!!a.scopeMismatch) - Number(!!b.scopeMismatch) ||
          affinity(b.producer, target.slug) - affinity(a.producer, target.slug) ||
          Number(returnsNoun(b.producer)) - Number(returnsNoun(a.producer)) ||
          extraInputs(a.producer) - extraInputs(b.producer) ||
          verbRank(a.producer) - verbRank(b.producer) ||
          a.producer.localeCompare(b.producer),
      );
      if (ranked.length) results.push({ target: target.slug, parameter, candidates: ranked.slice(0, topK) });
    }
  }
  return results;
}

/**
 * Turn candidates into edges without any LLM. Only the strongest tier present is used: up to three exact
 * matches, otherwise the best two noun matches. Weaker matches, and producers from a different scope when a
 * same-scope one exists, are never added alongside stronger ones, which protects precision.
 *
 * Bare `field` matches (a field with the right name, returned by a tool about something else) are left out:
 * on real APIs most of them are coincidences. They are still offered to the model as suggestions.
 */
export function schemaEdges(candidates: ParamCandidates[]): Edge[] {
  const edges: Edge[] = [];
  for (const { target, parameter, candidates: list } of candidates) {
    const best = list[0];
    if (!best || best.strength === "field") continue;
    const chosen = list
      .filter((c) => c.strength === best?.strength && !!c.scopeMismatch === !!best.scopeMismatch)
      .slice(0, best?.strength === "exact" ? 3 : 2);
    for (const c of chosen) {
      edges.push({
        sourceTool: c.producer,
        targetTool: target,
        parameter,
        reason: `${target} requires \`${parameter}\`; ${c.producer} returns \`${c.field}\``,
        evidence: "schema",
      });
    }
  }
  return edges;
}
