import { describe, expect, test } from "bun:test";
import { makeSheet, scoreSheet, wilson, type LabelSheet } from "../src/evalset.ts";
import type { Edge } from "../src/types.ts";
import { tool } from "./fixtures.ts";

const tools = [
  tool("k_list", "List", "k", {}, ["items[].id"]),
  tool("k_get", "Get", "k", { thing_id: "string", owner: "string" }),
  tool("k_del", "Delete", "k", { thing_id: "string" }),
  tool("k_opt", "Opt", "k", { name: "string" }),
];
const edge = (sourceTool: string, targetTool: string, parameter: string): Edge => ({ sourceTool, targetTool, parameter, reason: "r", evidence: "schema" });

describe("makeSheet", () => {
  const edges = [edge("k_list", "k_get", "thing_id")];

  test("has one slot per required identifier-like input, with the predictions attached", () => {
    const sheet = makeSheet(tools, edges);
    expect(sheet.slots.map((s) => `${s.target}:${s.parameter}`)).toEqual(["k_del:thing_id", "k_get:thing_id"]);
    expect(sheet.slots[1]!.predicted).toEqual([{ source: "k_list", reason: "r", correct: null }]);
    expect(sheet.slots[0]!.predicted).toEqual([]);
    expect(sheet.slots.every((s) => s.missing === null)).toBe(true);
  });

  test("a sample is reproducible from its seed and honours the size", () => {
    const many = Array.from({ length: 40 }, (_, i) => tool(`t${i}`, `T${i}`, "k", { thing_id: "string" }));
    const a = makeSheet(many, [], { size: 10, seed: 7 });
    expect(makeSheet(many, [], { size: 10, seed: 7 }).slots).toEqual(a.slots);
    expect(makeSheet(many, [], { size: 10, seed: 8 }).slots).not.toEqual(a.slots);
    expect(a.sample).toMatchObject({ slotsInSpec: 40, slotsInSheet: 10 });
  });
});

describe("scoreSheet", () => {
  const sheet = (slots: LabelSheet["slots"]): LabelSheet => ({ instructions: [], sample: { slotsInSpec: slots.length, slotsInSheet: slots.length, seed: 1 }, slots });

  test("precision counts wrong predictions, recall counts missed producers", () => {
    const s = scoreSheet(
      sheet([
        { target: "a", parameter: "x_id", predicted: [{ source: "p", reason: "", correct: true }, { source: "q", reason: "", correct: false }], missing: ["r"] },
        { target: "b", parameter: "x_id", predicted: [{ source: "p", reason: "", correct: true }], missing: [] },
      ]),
    );
    expect(s.precision.value).toBeCloseTo(2 / 3);
    expect(s.recall.value).toBeCloseTo(2 / 3);
    expect(s.wrongEdges).toEqual([{ target: "a", parameter: "x_id", source: "q" }]);
    expect(s.missedEdges).toEqual([{ target: "a", parameter: "x_id", source: "r" }]);
    expect(s.byParameter.x_id).toEqual({ correct: 2, wrong: 1, missed: 1 });
  });

  test("slots that are not fully reviewed are left out, not counted as right", () => {
    const s = scoreSheet(
      sheet([
        { target: "a", parameter: "x_id", predicted: [{ source: "p", reason: "", correct: null }], missing: [] },
        { target: "b", parameter: "x_id", predicted: [], missing: null },
        { target: "c", parameter: "x_id", predicted: [{ source: "p", reason: "", correct: true }], missing: [] },
      ]),
    );
    expect(s.slotsScored).toBe(1);
    expect(s.slotsUnreviewed).toBe(2);
    expect(s.precision.n).toBe(1);
  });

  test("an empty sheet gives no numbers rather than 100%", () => {
    expect(scoreSheet(sheet([])).precision.value).toBeNaN();
  });
});

describe("wilson", () => {
  test("is wide for small samples and never leaves [0, 1]", () => {
    const small = wilson(5, 5);
    expect(small.high).toBe(1);
    expect(small.low).toBeLessThan(0.6);
    expect(wilson(0, 10).low).toBe(0);
    expect(wilson(90, 100).high - wilson(90, 100).low).toBeLessThan(small.high - small.low);
  });
});
