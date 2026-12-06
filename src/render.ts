import type { Edge, ToolInfo } from "./types.ts";

export const VIS_NETWORK_SRC = "https://unpkg.com/vis-network@10.1.5/standalone/umd/vis-network.min.js";

const KNOWN_COLOURS: Record<string, string> = { googlesuper: "#4285F4", github: "#6e7681" };
const PALETTE = ["#e8590c", "#2f9e44", "#9c36b5", "#c2255c", "#0c8599", "#f08c00", "#5c7cfa"];

export interface RenderOptions {
  title?: string;
  /** Override where vis-network is loaded from (used for offline rendering and tests). */
  visSrc?: string;
}

/** JSON that is safe to embed inside a <script> element. */
export const safeJson = (value: unknown): string =>
  JSON.stringify(value).replace(/</g, "\\u003c").split(String.fromCharCode(0x2028)).join("\\u2028").split(String.fromCharCode(0x2029)).join("\\u2029");

export function renderGraphHTML(edges: Edge[], tools: ToolInfo[], options: RenderOptions = {}): string {
  const bySlug = new Map(tools.map((t) => [t.slug, t]));
  const slugs = [...new Set(edges.flatMap((e) => [e.sourceTool, e.targetTool]))].sort();

  const toolkits = [...new Set(slugs.map((s) => bySlug.get(s)?.toolkit ?? "unknown"))].sort();
  const colours: Record<string, string> = {};
  toolkits.forEach((tk, i) => {
    colours[tk] = KNOWN_COLOURS[tk] ?? PALETTE[i % PALETTE.length] ?? "#888888";
  });

  const nodes = slugs.map((slug) => {
    const tool = bySlug.get(slug);
    const toolkit = tool?.toolkit ?? "unknown";
    return {
      id: slug,
      label: tool?.name ?? slug,
      group: toolkit,
      tip: [slug, tool?.description].filter(Boolean).join("\n\n"),
    };
  });

  const links = edges.map((e) => ({
    from: e.sourceTool,
    to: e.targetTool,
    parameter: e.parameter,
    evidence: e.evidence,
    tip: `${e.parameter}\n${e.reason}\n(found by: ${e.evidence})`,
  }));

  const title = options.title ?? "ToolDAG";
  const data = safeJson({ nodes, links, colours, stats: { tools: tools.length, nodes: nodes.length, edges: edges.length } });

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<script src="${escapeHtml(options.visSrc ?? VIS_NETWORK_SRC)}"></script>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body { margin: 0; font-family: system-ui, sans-serif; background: #0f172a; color: #e2e8f0; display: flex; flex-direction: column; height: 100vh; }
  header { display: flex; flex-wrap: wrap; align-items: center; gap: 16px; padding: 10px 16px; border-bottom: 1px solid #334155; }
  h1 { margin: 0; font: 600 18px ui-monospace, monospace; }
  .stats { color: #94a3b8; font-size: 13px; }
  input { background: #1e293b; border: 1px solid #334155; color: inherit; padding: 6px 10px; border-radius: 6px; min-width: 220px; }
  .legend { display: flex; flex-wrap: wrap; gap: 14px; margin-left: auto; font-size: 12px; color: #cbd5e1; }
  .legend span { display: inline-flex; align-items: center; gap: 6px; }
  .swatch { width: 12px; height: 12px; border-radius: 3px; display: inline-block; }
  .line { width: 22px; height: 0; border-top: 2px solid #94a3b8; display: inline-block; }
  .line.dashed { border-top-style: dashed; }
  #net { flex: 1; min-height: 0; background: #1e293b; }
  .hint { color: #64748b; font-size: 12px; padding: 4px 16px; }
</style>
</head>
<body>
<header>
  <h1 id="title"></h1>
  <span class="stats" id="stats"></span>
  <input id="q" type="search" placeholder="Search tools" autocomplete="off">
  <div class="legend" id="legend"></div>
</header>
<div id="net"></div>
<div class="hint">Click a tool to highlight everything upstream and downstream of it. Click the background to reset. Hover an edge for the reason.</div>
<script>
(function () {
  var DATA = ${data};
  var TITLE = ${safeJson(title)};
  document.getElementById("title").textContent = TITLE;
  document.getElementById("stats").textContent = DATA.stats.nodes + " tools in graph (of " + DATA.stats.tools + ") \\u00b7 " + DATA.stats.edges + " edges";

  function tooltip(text) {
    var el = document.createElement("div");
    el.style.whiteSpace = "pre-wrap";
    el.style.maxWidth = "360px";
    el.textContent = text;
    return el;
  }

  var groups = {};
  Object.keys(DATA.colours).forEach(function (tk) {
    groups[tk] = { color: { background: DATA.colours[tk], border: DATA.colours[tk] }, font: { color: "#ffffff" } };
  });

  var NODES = DATA.nodes.map(function (n) {
    return { id: n.id, label: n.label, group: n.group, title: tooltip(n.tip) };
  });
  var LINKS = DATA.links.map(function (l, i) {
    return {
      id: i, from: l.from, to: l.to, label: l.parameter, title: tooltip(l.tip), arrows: "to",
      dashes: l.evidence === "llm", width: l.evidence === "both" ? 3 : 1.5
    };
  });

  var nodes = new vis.DataSet(NODES);
  var edges = new vis.DataSet(LINKS);
  var network = new vis.Network(document.getElementById("net"), { nodes: nodes, edges: edges }, {
    groups: groups,
    layout: { hierarchical: { enabled: true, direction: "LR", sortMethod: "directed", levelSeparation: 280, nodeSpacing: 90 } },
    physics: { enabled: false },
    nodes: { shape: "box", margin: 10, font: { size: 14 } },
    edges: { smooth: { type: "cubicBezier" }, font: { align: "middle", color: "#cbd5e1", strokeWidth: 0, size: 11 }, color: { color: "#94a3b8", highlight: "#e2e8f0" } },
    interaction: { hover: true, tooltipDelay: 150 }
  });

  var out = {}, inn = {};
  DATA.links.forEach(function (l) {
    (out[l.from] = out[l.from] || []).push(l.to);
    (inn[l.to] = inn[l.to] || []).push(l.from);
  });
  function reach(start, adj) {
    var seen = {}; seen[start] = true;
    var stack = [start];
    while (stack.length) {
      var n = stack.pop();
      (adj[n] || []).forEach(function (m) { if (!seen[m]) { seen[m] = true; stack.push(m); } });
    }
    return seen;
  }
  function highlight(id) {
    var up = reach(id, inn), down = reach(id, out), keep = {};
    Object.keys(up).concat(Object.keys(down)).forEach(function (k) { keep[k] = true; });
    nodes.update(NODES.map(function (n) {
      return { id: n.id, opacity: keep[n.id] ? 1 : 0.2, font: { color: keep[n.id] ? "#ffffff" : "rgba(255,255,255,0.3)" } };
    }));
    edges.update(LINKS.map(function (l) {
      var on = keep[l.from] && keep[l.to];
      return { id: l.id, color: { color: on ? "#94a3b8" : "rgba(148,163,184,0.12)" }, font: { color: on ? "#cbd5e1" : "rgba(203,213,225,0.15)" } };
    }));
  }
  function reset() {
    nodes.update(NODES.map(function (n) { return { id: n.id, opacity: 1, font: { color: "#ffffff" } }; }));
    edges.update(LINKS.map(function (l) { return { id: l.id, color: { color: "#94a3b8" }, font: { color: "#cbd5e1" } }; }));
  }
  network.on("click", function (p) {
    if (p.nodes.length) highlight(p.nodes[0]); else if (!p.edges.length) reset();
  });

  document.getElementById("q").addEventListener("input", function (ev) {
    var q = ev.target.value.trim().toLowerCase();
    if (!q) { network.unselectAll(); reset(); return; }
    var hit = NODES.filter(function (n) { return n.label.toLowerCase().indexOf(q) !== -1 || n.id.toLowerCase().indexOf(q) !== -1; })[0];
    if (hit) { network.selectNodes([hit.id]); network.focus(hit.id, { scale: 1, animation: true }); highlight(hit.id); }
  });

  var legend = document.getElementById("legend");
  function item(swatch, text) {
    var s = document.createElement("span");
    s.appendChild(swatch);
    s.appendChild(document.createTextNode(text));
    legend.appendChild(s);
  }
  Object.keys(DATA.colours).forEach(function (tk) {
    var sw = document.createElement("i"); sw.className = "swatch"; sw.style.background = DATA.colours[tk];
    item(sw, tk);
  });
  [["line", "schema match (thick: LLM agrees)"], ["line dashed", "LLM only"]].forEach(function (pair) {
    var sw = document.createElement("i"); sw.className = pair[0];
    item(sw, pair[1]);
  });
})();
</script>
</body>
</html>
`;
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
