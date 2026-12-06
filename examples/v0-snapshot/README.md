# v0 snapshot

Output of the original prototype, kept for reference. It is **not** readable by the current CLI.

- Tools are keyed by display name (`Create a blob`) rather than slug, and every tool's `inputs` and `outputs` are empty because the first version read the wrong fields from the SDK.
- 20 edges across 30 tools, generated from names and descriptions alone.
- `dependency_graph.html` colours every node as Google, because toolkit grouping checked display names for a `GITHUB` prefix.

All of this is fixed in the current pipeline; see the top-level README.
