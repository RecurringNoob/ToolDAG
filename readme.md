# ToolDAG

**Infer and visualize the prerequisite graph between API tools, so an LLM agent knows what to fetch *before* it calls something.**

Agents that call real APIs fail in a predictable way: they try to run an action without the inputs it needs. You can't delete a calendar ACL rule without a `rule_id`, and the only way to get one is to list the rules first. ToolDAG reads a toolkit's tool definitions, works out which tools produce the values other tools require, and turns that into a dependency graph, a machine-readable edge list, and an executable plan for any target tool.

![Sample dependency graph](docs/sample-graph.png)

*Sample output on a small synthetic toolset ([`examples/sample-tools.json`](examples/sample-tools.json)). Nodes are coloured by toolkit; click any tool to highlight everything upstream and downstream of it.*

## What you get

- **A dependency graph.** Parameter-level edges (`List ACL Rules --rule_id--> Get ACL Rule`) with a reason on each, rendered as a standalone, searchable HTML page.
- **A plan for any tool.** Ask what has to happen before a tool can run, and which values must come from the user:

  ```console
  $ bun run plan GITHUB_CREATE_A_REFERENCE
  Plan for GITHUB_CREATE_A_REFERENCE (4 steps)

  1. GITHUB_CREATE_A_BLOB  (Create a blob)
       ask user: owner, repo, content
  2. GITHUB_CREATE_A_TREE  (Create a tree)
       blob_sha <- GITHUB_CREATE_A_BLOB
       ask user: owner, repo
  3. GITHUB_CREATE_A_COMMIT  (Create a commit)
       tree_sha <- GITHUB_CREATE_A_TREE
       ask user: owner, repo, message
  4. GITHUB_CREATE_A_REFERENCE  (Create a reference)
       commit_sha <- GITHUB_CREATE_A_COMMIT
       ask user: owner, repo, ref
  ```

- **Edges you can audit.** Each edge records how it was found (`schema`, `llm` or `both`), and every edge is checked against the real tool list before it is kept.

## How it works

```mermaid
flowchart LR
    A["Fetch<br/>Composio SDK"] --> B["Strip<br/>slug, inputs, outputs"]
    B --> C["Match<br/>input names vs<br/>output fields"]
    C --> D["LLM select<br/>(optional)"]
    D --> E["Validate<br/>against real tools"]
    C --> E
    E --> F["Break cycles"]
    F --> G[("edges.json<br/>graph.html<br/>plan")]
```

1. **Fetch.** Pulls raw tool definitions for the chosen toolkits through the Composio SDK.
2. **Strip.** Reduces each tool to its slug, display name, required and optional inputs, and the leaf fields of its response. Full API schemas are large; this keeps prompts small.
3. **Match.** A deterministic pass links each required, identifier-like input (`thread_id`, `issue_number`, `tree_sha`) to tools whose output could supply it, by field name or by `<noun>_<id|number|sha>` against a producer for that noun. It skips destructive tools, tools that only echo the value back because they require it too, and, by default, other toolkits. This pass works on its own with `--no-llm`.
4. **LLM select (optional).** Consumer tools go to the model in batches, each with its suggested producers and a catalogue of candidate producer slugs. The model confirms, rejects or adds edges; it is asked for strict JSON and retried once on a bad reply.
5. **Validate.** Every edge, whatever its source, must reference two distinct tools that exist and a parameter the target actually declares. Names are normalized to canonical slugs; invented tools, unknown parameters, self-edges and duplicates are dropped and logged to `dropped.json`.
6. **Break cycles.** Edges that would make the graph cyclic are removed, so the result is a true DAG.

Anything that isn't identifier-like (`owner`, `message`, `query`) is treated as a value the user supplies, which is what the `ask user` lines in a plan mean.

### Edge format

```json
{
  "sourceTool": "GOOGLESUPER_GMAIL_LIST_THREADS",
  "targetTool": "GOOGLESUPER_GMAIL_REPLY_TO_THREAD",
  "parameter": "thread_id",
  "reason": "GOOGLESUPER_GMAIL_REPLY_TO_THREAD requires `thread_id`; GOOGLESUPER_GMAIL_LIST_THREADS returns `threads[].threadId`",
  "evidence": "schema"
}
```

`sourceTool` must run first; it produces the `parameter` that `targetTool` needs.

## Quick start

You'll need [Bun](https://bun.sh).

```bash
git clone https://github.com/RecurringNoob/ToolDAG.git
cd ToolDAG
bun install
```

**Try it with no keys**, using the bundled sample tools:

```bash
bun run build --from-tools examples/sample-tools.json --no-llm
bun run plan GITHUB_CREATE_A_REFERENCE
```

Then open `out/graph.html` in a browser (it loads vis-network from a CDN, so it needs an internet connection).

**Run it on real toolkits.** Get a [Composio](https://platform.composio.dev) API key and an [OpenRouter](https://openrouter.ai) API key, and copy `.env.example` to `.env`:

```bash
cp .env.example .env     # then fill in both keys
bun run build            # defaults to the googlesuper and github toolkits
```

Add `--no-llm` to skip the model and use schema matching only, or `--from-tools out/tools.json` to re-run inference without re-fetching tools.

## Commands

| Command | What it does |
| --- | --- |
| `bun run build` | Fetch tools, infer edges, write `out/` (`tools.json`, `edges.json`, `dropped.json`, `graph.html`) |
| `bun run render` | Rebuild `graph.html` from saved data, offline |
| `bun run validate` | Re-check saved edges against saved tools, for example after editing `edges.json` by hand |
| `bun run plan <TOOL>` | Print the prerequisite steps for a tool (slug or display name; `--json` for machine output) |
| `bun test` | Run the test suite |
| `bun run typecheck` | Type-check the project |

Useful `build` options: `--toolkits a,b`, `--limit <n>`, `--from-tools <file>`, `--no-llm`, `--model <id>` (or `TOOLDAG_MODEL`), `--batch-size <n>`, `--out <dir>`. Run `bun run src/index.ts --help` for the full list.

## Project layout

| Path | What it is |
| --- | --- |
| `src/strip.ts` | Reduce raw SDK tools to the fields analysis needs |
| `src/candidates.ts` | Deterministic producer matching and schema-only edges |
| `src/infer.ts` | Prompt building, batching, JSON parsing and retries for the model step |
| `src/validate.ts` | Check edges against the real tool list; merge evidence |
| `src/graph.ts` | Cycle removal, plan resolver, graph statistics |
| `src/render.ts` | Standalone HTML graph (vis-network) |
| `src/pipeline.ts` | Wires the stages together |
| `src/index.ts` | CLI |
| `tests/` | Unit tests; the model is replaced with a stub |
| `examples/` | Sample tools for a keyless demo, and the original prototype's output |

## Design notes

- **Parameter-level edges, not just "A before B".** Knowing *which* value flows from one tool to the next is what lets an agent fill in arguments, not merely order calls.
- **Deterministic first, model second.** Schema matching is cheap, reproducible and explainable, so the model is used to confirm and extend it rather than to discover everything from scratch.
- **The model is never trusted.** Its output is validated against the real tool list, so a hallucinated tool or parameter cannot reach the graph.
- **Keyed by slug.** Display names aren't unique or stable; canonical slugs are, and they are what an agent actually calls.
- **Plain data in, plain data out.** Everything is JSON on disk, so each stage can be re-run, diffed or edited by hand.

## Status and limitations

- **Not yet run against live data since the rewrite.** The pipeline is covered by tests using synthetic tools and a stubbed model, and the sample above runs end to end offline. It has not yet been run against live Composio and OpenRouter data, so there are no real-toolkit numbers here yet. The original prototype's output is kept in [`examples/v0-snapshot`](examples/v0-snapshot).
- **No accuracy measurement yet.** There is no hand-labelled gold set, so edge precision and recall are unknown.
- **Heuristic matching.** Only identifier-like inputs are treated as dependencies. Values such as `owner` and `repo` are assumed to come from the user, and cross-toolkit dependencies are off by default.
- **One producer per parameter in a plan.** The resolver picks the best-ranked producer and lists the others as alternatives; it doesn't model "any of these".
- **Tool count is bounded by `--limit`.** The SDK version in use doesn't expose pagination, so `build` warns when it hits the limit.

## Roadmap

1. Run on the full Google and GitHub toolkits and publish the results.
2. Build a small hand-labelled gold set and report edge precision and recall.
3. Cache model responses by prompt hash so runs are reproducible and cheaper to repeat.
4. Expose the plan resolver as an MCP tool, so an agent can ask "what do I need before calling X?".
5. Graph UI: filter by toolkit or parameter, and show the full plan for a selected tool.

## Tech stack

TypeScript, Bun, [`@composio/core`](https://www.npmjs.com/package/@composio/core), Zod, the OpenAI SDK pointed at OpenRouter, vis-network.

## License

ISC (as declared in `package.json`).