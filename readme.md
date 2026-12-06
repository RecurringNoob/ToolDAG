# ToolDAG

**Infer and visualize the prerequisite graph between API tools, so an LLM agent knows what to fetch *before* it calls something.**

Agents that call real APIs fail in a predictable way: they try to run an action without the inputs it needs. You can't delete a calendar ACL rule without a `rule_id`, and the only way to get one is to list the rules first. ToolDAG takes a toolkit's raw tool definitions, asks an LLM which tools must run before which others, and renders the result as an interactive dependency graph.

Every edge is parameter-level and carries a human-readable reason, so it can be audited rather than just trusted.

```mermaid
flowchart LR
    subgraph gh["GitHub · Git data API"]
        blob["Create a blob"] -->|tree| tree["Create a tree"]
        tree -->|tree| commit["Create a commit"]
        commit -->|commit| ref["Create a reference"]
    end
    subgraph gcal["Google Calendar · ACL"]
        list["List ACL Rules"] -->|rule_id| get["Get ACL Rule"]
        list -->|rule_id| patch["Patch ACL Rule"]
        list -->|rule_id| update["Update ACL Rule"]
        list -->|rule_id| del["Delete ACL Rule"]
    end
```

*Real edges from the committed snapshot in [`data_edges.json`](data_edges.json).*

## How it works

```mermaid
flowchart LR
    A["Composio SDK<br/>raw tool schemas"] --> B["Strip<br/>name, description,<br/>required inputs, outputs"]
    B --> C["LLM inference<br/>(OpenRouter)"]
    C --> D[("data_edges.json")]
    D --> E["dependency_graph.html<br/>(vis-network)"]
```

1. **Fetch.** Pulls raw tool definitions for the `googlesuper` and `github` toolkits through the Composio SDK (100 tools per toolkit).
2. **Strip.** Compresses each tool down to its name, description, required input parameters and response fields. Full API schemas are large; this keeps each toolkit inside a single prompt.
3. **Infer.** Sends the compressed toolkit to an LLM (`meta-llama/llama-3.1-70b-instruct` via OpenRouter) with a strict instruction to return only a JSON array of edges.
4. **Render.** Writes a standalone HTML page using [vis-network](https://visjs.github.io/vis-network/docs/network/): left-to-right hierarchical layout, the parameter shown on each edge, and the model's reasoning on hover.

### Edge format

```json
{
  "sourceTool": "List ACL Rules",
  "targetTool": "Delete ACL Rule",
  "parameter": "rule_id",
  "reason": "Delete ACL Rule requires a rule_id to delete an ACL rule"
}
```

`sourceTool` must run first; it produces the `parameter` that `targetTool` needs.

## Quick start

You'll need [Bun](https://bun.sh), a [Composio](https://platform.composio.dev) API key and an [OpenRouter](https://openrouter.ai) API key.

```bash
git clone https://github.com/RecurringNoob/ToolDAG.git
cd ToolDAG
bun install

cat > .env <<'EOF'
COMPOSIO_API_KEY=your_composio_key
OPENROUTER_API_KEY=your_openrouter_key
EOF

bun run src/index.ts
```

Then open `dependency_graph.html` in a browser. A pre-generated snapshot is already committed, so you can look at the graph without any keys (the page loads vis-network from a CDN, so it needs an internet connection).

A run overwrites `data_stripped_tools.json`, `data_edges.json` and `dependency_graph.html`.

## Repository layout

| Path | What it is |
| --- | --- |
| `src/index.ts` | The whole pipeline: fetch, strip, infer, render |
| `data_stripped_tools.json` | Compressed tool definitions, `{ google: [...], github: [...] }` |
| `data_edges.json` | Inferred dependency edges |
| `dependency_graph.html` | Generated interactive graph |

## Snapshot

| | |
| --- | --- |
| Toolkits | Google Super, GitHub |
| Tools fetched | 200 (100 per toolkit) |
| Edges inferred | 20 |
| Tools in the graph | 30 |
| Longest chain | 5 tools |

## Design notes

- **Parameter-level edges, not just "A before B".** Knowing *which* value flows from one tool to the next is what lets an agent fill in arguments, not merely order calls.
- **Every edge explains itself.** The `reason` field makes the output reviewable and gives a natural hook for evaluating it.
- **LLM for inference, static HTML for output.** No server, no build step, and the graph is a single file you can share.
- **Hierarchical layout with physics off.** Dependencies are directional, so a left-to-right layered layout reads far better than a force-directed blob.

## Status and known limitations

ToolDAG started as a time-boxed prototype. The pipeline works end to end; these are the gaps I know about:

- **Schema extraction is incomplete.** The stripper reads `parameters.required` and `response.properties`, and in the committed snapshot every tool's `inputs` and `outputs` come back empty. The model is currently reasoning from tool names and descriptions only.
- **Coverage is thin.** Each toolkit is capped at 100 tools and sent as one un-chunked prompt. The 20 edges in the snapshot touch 24 of 200 tools.
- **Output isn't validated.** Edges aren't checked against the fetched tool list. In the snapshot, 6 of the 30 node names don't exactly match any fetched tool.
- **Node colours.** Toolkit grouping checks for a `GITHUB` prefix on display names, so all nodes currently render in the Google colour.
- **No evaluation or tests yet**, and LLM output varies between runs.

## Roadmap

1. Fix schema extraction so `inputs` and `outputs` are populated, and confirm the raw tool shape the SDK returns.
2. Go hybrid: match required input names against other tools' output fields deterministically first, and use the LLM only for ambiguous cases and for writing reasons.
3. Validate and normalize: reject edges with unknown tools or parameters, deduplicate, and detect cycles.
4. Paginate through every tool in a toolkit and chunk prompts by resource or category.
5. Build a small hand-labelled gold set and report edge precision and recall.
6. Add a resolver: given a target tool, return the ordered prerequisite calls (a topological sort over the graph).
7. Expose that resolver as an MCP tool so an agent can ask "what do I need before calling X?".
8. Improve the graph UI: per-toolkit colours, search, parameter filters, and click-to-highlight upstream and downstream tools.

## Tech stack

TypeScript, Bun, [`@composio/core`](https://www.npmjs.com/package/@composio/core), OpenAI SDK pointed at OpenRouter, vis-network.

## License

ISC (as declared in `package.json`).