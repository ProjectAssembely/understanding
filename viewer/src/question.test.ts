import { describe, expect, it } from "vitest";
import { buildIndex } from "./model";
import { answerLocally, isQuestion, terms } from "./question";
import type { Analysis, GNode } from "./types";

const ev = { path: "a.py", line: 1, snippet: "x", commit_sha: "s" };
const n = (id: string, kind: GNode["kind"], doc: string | null = null): GNode => ({
  id, kind, name: id.split(/[.:]/).pop()!, path: `${id.split(":")[0].replace(/\./g, "/")}.py`, line_start: 1, line_end: 2, parent: null, language: "python", doc,
});
const analysis = {
  repo: "d", commit_sha: "s",
  nodes: [
    n("web.session", "module"), n("web.session:set_cookie", "function"), n("web.session:read_header", "function", "Parse the Cookie header."),
    n("web.views:index", "function"), n("ext:http.cookies", "external"), n("web.util:jar", "function"),
  ],
  edges: [{ source: "web.util:jar", target: "ext:http.cookies", kind: "calls", confidence: "exact", evidence: ev }],
  effects: [], findings: [], unresolved: [], errors: [],
} as unknown as Analysis;

describe("questions in the search bar", () => {
  it("tells questions from names", () => {
    expect(isQuestion("where are cookies handled")).toBe(true);
    expect(isQuestion("what does this do?")).toBe(true);
    expect(isQuestion("set_cookie")).toBe(false);
    expect(isQuestion("web session")).toBe(false);
  });

  it("keeps only the words that matter, stemmed", () => {
    expect(terms("Where are cookies handled?")).toEqual([["cookie", "cooky"]]);
    expect(terms("where are settings loaded").flat()).toEqual(expect.arrayContaining(["setting", "config", "load", "read"]));
  });

  it("finds places by name, notes and the libraries they call", () => {
    const ids = answerLocally(buildIndex(analysis), "where are cookies handled").map((m) => m.node.id);
    expect(ids[0]).toBe("web.session:set_cookie");
    expect(ids).toContain("web.session:read_header");
    expect(ids).toContain("web.util:jar");
    expect(ids).not.toContain("web.views:index");
  });
});
