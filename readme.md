# ToolDAG

**Read an API's OpenAPI spec and work out which operations must run before others, so an LLM agent knows what to fetch *before* it calls something.**

Agents that call real APIs fail in a predictable way: they try to run an action without the inputs it needs. You can't delete a calendar ACL rule without a `ruleId`, and the only way to get one is to list the rules first. ToolDAG treats every operation in an OpenAPI spec as a tool, works out which tools produce the values other tools require, and turns that into a dependency graph, a machine-readable edge list, and an executable plan for any target tool. No accounts or API keys are needed for the core pipeline.

![Dependency graph for Google Calendar's calendar list and ACL operations](docs/sample-graph.png)

*Real output for Google Calendar's `calendarList` and `acl` operations, built with `--include '^calendar\.(calendarList|acl)\.'`. Click any tool in the page to highlight everything upstream and downstream of it.*

## What you get

- **A dependency graph.** Parameter-level edges (`calendar.acl.list --ruleId--> calendar.acl.delete`) with a reason on each, rendered as a standalone, searchable HTML page.
- **A plan for any tool.** Ask what has to happen before a tool can run, and which values must come from the user:

  ```console
  $ npm run plan -- calendar.acl.delete
  Plan for calendar.acl.delete (3 steps)

  1. calendar.calendarList.list
  2. calendar.acl.list
       calendarId <- calendar.calendarList.list   [or: calendar.calendars.insert]
  3. calendar.acl.delete
       calendarId <- calendar.calendarList.list   [or: calendar.calendars.insert]
       ruleId <- calendar.acl.list   [or: calendar.acl.insert]
  ```

- **Edges you can audit.** Each edge records how it was found (`schema`, `llm` or `both`), and every edge is checked against the real tool list before it is kept.

## Try it

You need Node 22.18 or newer. No keys are required for this.

```bash
git clone https://github.com/RecurringNoob/ToolDAG.git
cd ToolDAG
npm install

# Google Calendar's OpenAPI spec (37 operations), schema matching only
npm run build -- --no-llm --openapi calendar=https://raw.githubusercontent.com/APIs-guru/openapi-directory/main/APIs/googleapis.com/calendar/v3/openapi.yaml
npm run plan -- calendar.events.delete
```

Then open `out/graph.html` in a browser (it loads vis-network from a CDN, so it needs an internet connection).

**A bigger API.** GitHub's whole REST API is one 14 MB spec:

```bash
npm run build -- --no-llm \
  --openapi github=https://raw.githubusercontent.com/github/rest-api-description/main/descriptions/api.github.com/api.github.com.json
npm run plan -- pulls/merge
```

A graph this size is unreadable as a picture, so scope it with `--include`, a regular expression on tool slugs, for example `--include '^(pulls|issues)/'`. `plan` works on the full graph either way.

**Offline demo.** `examples/sample-tools.json` is a small synthetic toolset: `npm run build -- --no-llm --from-tools examples/sample-tools.json`.

**With a model.** Add a [Gemini](https://aistudio.google.com/apikey) API key and leave out `--no-llm`:

```bash
cp .env.example .env     # then set GEMINI_API_KEY
npm run build -- --openapi github=./api.github.com.json --include '^gists/'
```

## How it works

```mermaid
flowchart LR
    A["Read<br/>OpenAPI 3 spec"] --> B["Strip<br/>slug, inputs, outputs"]
    B --> C["Match<br/>input names vs<br/>output fields"]
    C --> D["LLM select<br/>(optional)"]
    D --> E["Validate<br/>against real tools"]
    C --> E
    E --> F["Break cycles"]
    F --> G[("edges.json<br/>graph.html<br/>plan")]
```

1. **Read.** Every operation in an OpenAPI 3 spec (JSON or YAML, from a file or a URL) becomes a tool. Its slug is the `operationId`; its inputs are the path and query parameters plus the JSON request body's fields; its outputs are the fields of the first 2xx JSON response. `$ref` and `allOf` are resolved, `oneOf` and `anyOf` are merged, and deprecated operations are skipped. A bare-array response is exposed as `items[]`.
2. **Strip.** Reduces each tool to its slug, name, required and optional inputs, and the leaf fields of its response, listing an item's own fields before nested ones.
3. **Match.** A deterministic pass links each required, identifier-like input (`calendarId`, `issue_number`, `tree_sha`) to tools whose output could supply it. It compares field names, uses the tool's own name to decide what resource it operates on (so `pulls/list-review-comments` beats `gists/list-comments` as the source of a pull request's `comment_id`), and ranks producers you could actually call first. It skips destructive tools and tools that only echo a value back, and it prefers producers in the same scope. When producers tie on name, the one whose response is the resource itself wins (so `calendars.insert`, which returns a `Calendar`, is kept ahead of `calendarList.insert`), and plural and singular names are treated as the same word. This pass works on its own with `--no-llm`.
4. **LLM select (optional).** Consumer tools go to Gemini in batches, each with its suggested producers and a catalogue of candidate producer slugs. The model confirms, rejects or adds edges. It is asked for schema-constrained JSON and retried once, after a short pause, on a bad reply or a rate-limit error.
5. **Validate.** Every edge, whatever its source, must reference two distinct tools that exist and a parameter the target actually declares. Names are normalized; invented tools or parameters, self-edges and duplicates are dropped and logged to `dropped.json`.
6. **Break cycles.** Where edges form a cycle, each cycle loses its weakest edge (model-only before schema-backed, update or upload producers before read ones, `get` before `list`), so the result is a true DAG.

Anything that isn't identifier-like (`owner`, `message`, `query`) is treated as a value the user supplies, which is what the `ask user` lines in a plan mean.

### Edge format

```json
{
  "sourceTool": "calendar.acl.list",
  "targetTool": "calendar.acl.delete",
  "parameter": "ruleId",
  "reason": "calendar.acl.delete requires `ruleId`; calendar.acl.list returns `items[].id`",
  "evidence": "schema"
}
```

`sourceTool` must run first; it produces the `parameter` that `targetTool` needs.

## Commands

| Command | What it does |
| --- | --- |
| `npm run build -- <options>` | Read specs, infer edges, write `out/` (`tools.json`, `edges.json`, `dropped.json`, `graph.html`) |
| `npm run render` | Rebuild `graph.html` from saved data, offline |
| `npm run validate` | Re-check saved edges against saved tools, for example after editing `edges.json` by hand |
| `npm run plan -- <TOOL>` | Print the prerequisite steps for a tool (slug or display name; `--json` for machine output) |
| `npm run eval -- init` | Write a random sample of inputs to `out/labels.json` for you to label by hand (`--sample`, `--seed`, `--sheet`) |
| `npm run eval -- score <sheet>` | Compute precision and recall from a labelled sheet |
| `npm run typecheck` | Type-check the project |
| `bun test` | Run the test suite (uses Bun's test runner) |

`build` options: `--openapi [name=]<path-or-URL>` (repeat for several APIs), `--include <regex>`, `--from-tools <file>`, `--no-llm`, `--model <id>` (or `TOOLDAG_MODEL`), `--batch-size <n>`, `--out <dir>`. The default model is `gemini-3.5-flash-lite`, chosen for speed and cost. Gemini model IDs change over time, so check [Google's model list](https://ai.google.dev/gemini-api/docs/models) if one is rejected. Run `node src/index.ts --help` for the full list.

## Results so far

Run offline (`--no-llm`) on GitHub's REST spec and Google Calendar's together:

| | |
| --- | --- |
| Operations read | 1,325 (1,288 GitHub, 37 Calendar) |
| Tools after skipping deprecated ones | 1,287 |
| Edges inferred | 1,205, all from schema matching |
| Tools in the graph | 678 |
| Longest prerequisite chain | 6 tools |
| Edges dropped to break cycles | 9 |
| Run time | under 2 seconds |

I spot-checked plans for several operations (Calendar ACL and event deletion, GitHub gist comments and pull request merges) and they came out as the correct chains. The 9 cycle-breaking drops are mostly the kind of edge you'd want gone: a `get` that returns its parent's id as a plain foreign-key field offered as the source for a `list`.

These are spot checks, not a measurement. See the limitations below.

## Measuring accuracy

`eval/` holds two sheets drawn with `eval init` (seed 1): all 37 Calendar inputs and a random 50 of GitHub's 617. Each sheet lists the required identifier-like inputs and what the matcher predicted for them. To score the matcher, label every predicted edge `true` or `false`, list any producers it missed under `missing` (`[]` if none), then run `npm run eval -- score eval/github.labels.json`. The scorer reports precision and recall with 95% Wilson intervals, and leaves out any input you haven't fully reviewed.

The matcher was tuned while looking at Calendar, so score GitHub for a fair number; Calendar's will read high. Edges for the same input aren't independent, so treat the intervals as optimistic.

## Project layout

| Path | What it is |
| --- | --- |
| `src/openapi.ts` | Turn an OpenAPI 3 document into tool definitions |
| `src/strip.ts` | Reduce tool definitions to the fields analysis needs |
| `src/candidates.ts` | Deterministic producer matching and schema-only edges |
| `src/infer.ts` | Prompt building, batching, JSON parsing and retries for the model step |
| `src/llm.ts` | Model client interface and the Gemini adapter |
| `src/validate.ts` | Check edges against the real tool list; merge evidence |
| `src/evalset.ts` | Build labelling sheets and score them |
| `src/graph.ts` | Cycle removal, plan resolver, graph statistics |
| `src/render.ts` | Standalone HTML graph (vis-network) |
| `src/pipeline.ts` | Wires the stages together |
| `src/index.ts` | CLI |
| `tests/` | Unit tests; the model is replaced with a stub |
| `examples/` | A small synthetic toolset, and the original prototype's output |

## Design notes

- **Parameter-level edges, not just "A before B".** Knowing *which* value flows from one tool to the next is what lets an agent fill in arguments, not merely order calls.
- **Deterministic first, model second.** Schema matching is cheap, reproducible and explainable, so the model is used to confirm and extend it rather than to discover everything from scratch.
- **The model is never trusted.** Its output is validated against the real tool list, so a hallucinated tool or parameter cannot reach the graph.
- **Plain specs as the source.** OpenAPI is how most APIs already describe themselves, so adding an API means pointing at its spec rather than writing an integration.
- **Plain data in, plain data out.** Everything is JSON on disk, so each stage can be re-run, diffed or edited by hand.

## Limitations

- **No accuracy measurement yet.** There is no hand-labelled gold set, so edge precision and recall are unknown. The numbers above count edges; they don't say how many are right.
- **The Gemini step has not been run against the live API.** It is covered by tests with a stubbed model. The schema-matching results above don't depend on it.
- **Heuristic matching.** Only identifier-like inputs are treated as dependencies, and the matcher leans on naming conventions. Values such as `owner` and `repo` are assumed to come from the user.
- **OpenAPI 3 only.** Swagger 2.0 is rejected with a message, external `$ref`s aren't followed, and only path, query and JSON-body inputs are read (not headers, cookies or form bodies).
- **Large graphs need scoping.** The page lays tools out in layers, which works for dozens of tools. For hundreds, use `--include`.
- **One producer per parameter in a plan.** The resolver picks the best-ranked producer and lists the others as alternatives; it doesn't model "any of these".

## Roadmap

1. Build a small hand-labelled gold set and report edge precision and recall.
2. Run the Gemini step on a real spec and publish how much it adds or removes.
3. Cache model responses by prompt hash so runs are reproducible and cheaper to repeat.
4. Expose the plan resolver as an MCP tool, so an agent can ask "what do I need before calling X?".
5. Graph UI: filter by tag or parameter, and show the full plan for a selected tool.

## Tech stack

TypeScript, Node, [`yaml`](https://www.npmjs.com/package/yaml), Zod, the Google Gen AI SDK (`@google/genai`) for the optional Gemini step, vis-network.

## License

ISC (as declared in `package.json`).