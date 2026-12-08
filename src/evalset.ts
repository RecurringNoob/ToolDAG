import { isIdLike } from "./candidates.ts";
import type { Edge, ToolInfo } from "./types.ts";

/** One (tool, required input) pair: the unit a person judges. */
export interface Slot {
  target: string;
  parameter: string;
  /** What the pipeline predicted. Set `correct` to true or false on each. */
  predicted: { source: string; reason: string; correct: boolean | null }[];
  /** Tools that really could supply this input but were not predicted. `null` means not reviewed yet; use `[]` if none were missed. */
  missing: string[] | null;
}

export interface LabelSheet {
  instructions: string[];
  sample: { slotsInSpec: number; slotsInSheet: number; seed: number };
  slots: Slot[];
}

export const INSTRUCTIONS = [
  "For every predicted edge set `correct` to true or false. True means: calling `source` returns a real value you could pass as `parameter` to `target`. Alternatives count, so a tool that creates the thing is as correct as one that lists it.",
  "For every slot set `missing` to a list of tool slugs that could also supply the value but were not predicted, or to [] if nothing was missed. A slot left at null is not scored.",
  "Judge from the API's own documentation, not from what the tool names suggest. Do not edit anything else.",
];

/** Small deterministic PRNG so a sample can be reproduced from its seed. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Build a sheet of up to `size` slots, chosen at random but reproducibly, from every required identifier-like input. */
export function makeSheet(tools: ToolInfo[], edges: Edge[], options: { size?: number; seed?: number } = {}): LabelSheet {
  const { size = 50, seed = 1 } = options;
  const all = new Map<string, Slot>();
  for (const t of tools) {
    for (const parameter of Object.keys(t.required)) {
      if (isIdLike(parameter)) all.set(`${t.slug}\0${parameter}`, { target: t.slug, parameter, predicted: [], missing: null });
    }
  }
  for (const e of edges) {
    all.get(`${e.targetTool}\0${e.parameter}`)?.predicted.push({ source: e.sourceTool, reason: e.reason, correct: null });
  }
  const slots = [...all.values()].sort((a, b) => `${a.target} ${a.parameter}`.localeCompare(`${b.target} ${b.parameter}`));
  const random = mulberry32(seed);
  const shuffled = slots.map((s) => ({ s, k: random() })).sort((a, b) => a.k - b.k).map((x) => x.s);
  const chosen = shuffled.slice(0, size).sort((a, b) => `${a.target} ${a.parameter}`.localeCompare(`${b.target} ${b.parameter}`));
  return { instructions: INSTRUCTIONS, sample: { slotsInSpec: slots.length, slotsInSheet: chosen.length, seed }, slots: chosen };
}

export interface Rate {
  value: number;
  n: number;
  low: number;
  high: number;
}

/** Wilson score interval (95%) for a proportion; honest for small samples. */
export function wilson(successes: number, n: number): Rate {
  if (n === 0) return { value: NaN, n, low: NaN, high: NaN };
  const z = 1.96;
  const p = successes / n;
  const d = 1 + (z * z) / n;
  const centre = (p + (z * z) / (2 * n)) / d;
  const half = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / d;
  return { value: p, n, low: Math.max(0, centre - half), high: Math.min(1, centre + half) };
}

export interface Score {
  precision: Rate;
  recall: Rate;
  byParameter: Record<string, { correct: number; wrong: number; missed: number }>;
  slotsScored: number;
  slotsUnreviewed: number;
  wrongEdges: { target: string; parameter: string; source: string }[];
  missedEdges: { target: string; parameter: string; source: string }[];
}

/** Score a filled-in sheet. Slots with any unlabelled edge or an unreviewed `missing` are left out and counted. */
export function scoreSheet(sheet: LabelSheet): Score {
  const byParameter: Score["byParameter"] = {};
  const wrongEdges: Score["wrongEdges"] = [];
  const missedEdges: Score["missedEdges"] = [];
  let correct = 0;
  let wrong = 0;
  let missed = 0;
  let slotsScored = 0;
  for (const slot of sheet.slots) {
    if (slot.missing === null || slot.predicted.some((p) => p.correct === null)) continue;
    slotsScored++;
    const row = (byParameter[slot.parameter] ??= { correct: 0, wrong: 0, missed: 0 });
    for (const p of slot.predicted) {
      if (p.correct) (correct++, row.correct++);
      else {
        wrong++;
        row.wrong++;
        wrongEdges.push({ target: slot.target, parameter: slot.parameter, source: p.source });
      }
    }
    for (const source of slot.missing) {
      missed++;
      row.missed++;
      missedEdges.push({ target: slot.target, parameter: slot.parameter, source });
    }
  }
  return {
    precision: wilson(correct, correct + wrong),
    recall: wilson(correct, correct + missed),
    byParameter,
    slotsScored,
    slotsUnreviewed: sheet.slots.length - slotsScored,
    wrongEdges,
    missedEdges,
  };
}

const pct = (r: Rate) => (Number.isNaN(r.value) ? "n/a" : `${(r.value * 100).toFixed(0)}% (95% interval ${(r.low * 100).toFixed(0)}-${(r.high * 100).toFixed(0)}%, n=${r.n})`);

export function formatScore(s: Score): string {
  const lines = [
    `Slots scored: ${s.slotsScored}${s.slotsUnreviewed ? ` (${s.slotsUnreviewed} left out: unlabelled edge or \`missing\` still null)` : ""}`,
    `Precision: ${pct(s.precision)}`,
    `Recall:    ${pct(s.recall)}`,
    "",
    "By parameter:",
    ...Object.entries(s.byParameter).map(([p, r]) => `  ${p}: ${r.correct} correct, ${r.wrong} wrong, ${r.missed} missed`),
  ];
  if (s.wrongEdges.length) lines.push("", "Wrong edges:", ...s.wrongEdges.map((e) => `  ${e.source} -> ${e.target} (${e.parameter})`));
  if (s.missedEdges.length) lines.push("", "Missed edges:", ...s.missedEdges.map((e) => `  ${e.source} -> ${e.target} (${e.parameter})`));
  return lines.join("\n");
}
