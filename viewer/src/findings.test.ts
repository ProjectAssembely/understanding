import { describe, expect, it } from "vitest";
import { matters, seriousFindings } from "./findings";
import { buildIndex } from "./model";
import type { Analysis, Finding, GNode } from "./types";

const fn = (id: string, path: string): GNode => ({
  id, kind: "function", name: id.split(":")[1], path, line_start: 1, line_end: 4, parent: null, language: "python",
});
const hit = (node: string, path: string, severity: Finding["severity"]): Finding => ({
  rule_id: "SEC-X", severity, message: "m", kind: "security", node, evidence: [{ path, line: 1, snippet: "", commit_sha: "s" }],
});
const findings = [
  hit("app:run", "app.py", "high"),
  hit("app:run", "app.py", "low"),
  hit("tests:test_rules", "tests/test_rules.py", "high"),
  hit("tests:test_rules", "tests/test_rules.py", "low"),
  hit("docs:conf", "docs/conf.py", "medium"),
];
const analysis = {
  repo: "demo", commit_sha: "local",
  nodes: [fn("app:run", "app.py"), fn("tests:test_rules", "tests/test_rules.py"), fn("docs:conf", "docs/conf.py")],
  edges: [], effects: [], findings, unresolved: [], errors: [],
} as unknown as Analysis;
const index = buildIndex(analysis);

describe("findings that count", () => {
  it("leaves out low hits and hits in tests or docs", () => {
    expect(findings.map((f) => matters(index, f))).toEqual([true, false, false, false, false]);
  });
  it("gives one count for the badge and the panel", () => {
    expect(seriousFindings(index)).toEqual([findings[0]]);
  });
});
