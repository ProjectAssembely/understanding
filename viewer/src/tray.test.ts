import { describe, expect, it } from "vitest";
import { buildIndex } from "./model";
import { brief, suggestions, workOrder, type TrayItem } from "./tray";
import type { Analysis, GEdge, GNode } from "./types";

const ev = { path: "a.py", line: 1, snippet: "x", commit_sha: "s" };
const fn = (id: string, path: string, line: number): GNode => ({
  id, kind: "function", name: id.split(":")[1], path, line_start: line, line_end: line + 3, parent: null, language: "python",
});
const call = (source: string, target: string): GEdge => ({ source, target, kind: "calls", confidence: "exact", evidence: ev });
const analysis = {
  repo: "demo", commit_sha: "local",
  nodes: [fn("app:top", "app.py", 1), fn("app:mid", "app.py", 10), fn("lib:low", "lib.py", 5), fn("tests:test_low", "tests/test_lib.py", 1)],
  edges: [call("app:top", "app:mid"), call("app:mid", "lib:low"), call("tests:test_low", "lib:low")],
  effects: [{ node: "lib:low", category: "network", detail: "", evidence: ev }],
  findings: [], unresolved: [], errors: [],
} as unknown as Analysis;
const index = buildIndex(analysis);
const item = (id: string, type: TrayItem["type"] = "fix", note = ""): TrayItem => ({ key: id, target: { kind: "node", id }, type, note, at: "" });

describe("tray", () => {
  it("orders work bottom-up: what others call comes first", () => {
    const order = workOrder(index, [item("app:top"), item("app:mid"), item("lib:low")]).map((t) => t.target.id);
    expect(order).toEqual(["lib:low", "app:mid", "app:top"]);
  });
  it("suggests tests and care around side effects", () => {
    expect(suggestions(index, item("lib:low")).join(" ")).toMatch(/Tested by test_low.*network/);
    expect(suggestions(index, item("app:top")).join(" ")).toMatch(/No test calls it/);
  });
  it("writes one brief grouped by kind, with places and notes", () => {
    const md = brief(index, [item("app:top", "fix", "crashes on empty input"), item("lib:low", "question", "why retry 3 times?")]);
    expect(md).toContain("## Fix");
    expect(md).toContain("`app.py:1-4`");
    expect(md).toContain("crashes on empty input");
    expect(md).toContain("## Questions to answer");
    expect(md.indexOf("## Fix")).toBeLessThan(md.indexOf("## Questions"));
  });
});
