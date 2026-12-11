import { describe, expect, it } from "vitest";
import { highlight } from "./highlight";

const kinds = (line: string) => highlight([line])[0].filter((t) => t.t.trim()).map((t) => `${t.k}:${t.t.trim()}`);

describe("highlight", () => {
  it("marks keywords, the defined name, self and comments", () => {
    expect(kinds("def send(self, request):  # go")).toEqual([
      "kw:def", "def:send", ":(", "self:self", ":,", "name:request", ":)", "op::", "com:# go",
    ]);
  });
  it("keeps strings whole, with prefixes and escapes", () => {
    const toks = highlight([`x = f"a\\"b" + 'c'`])[0];
    expect(toks.filter((t) => t.k === "str").map((t) => t.t)).toEqual([`f"a\\"b"`, `'c'`]);
  });
  it("carries a docstring across lines", () => {
    const out = highlight(['    """Start', "    still inside", '    end."""', "    return 1"]);
    expect(out[1].every((t) => t.k === "str")).toBe(true);
    expect(out[2][0].k).toBe("str");
    expect(out[3].map((t) => t.k)).toContain("kw");
    expect(out[3].map((t) => t.k)).toContain("num");
  });
  it("marks decorators only at the start of a line", () => {
    expect(kinds("@property")).toEqual(["dec:@property"]);
    expect(kinds("a @ b")).not.toContain("dec:@");
  });
  it("keeps the text unchanged", () => {
    const src = ["class A(B):", "    x = r'\\d+'  # pattern", "    y = 0x1F"];
    expect(highlight(src).map((l) => l.map((t) => t.t).join(""))).toEqual(src);
  });
});

describe("words", () => {
  it("keeps every name its own token", () => {
    const names = highlight(["x = foo.bar(baz)"])[0].filter((t) => t.k === "name").map((t) => t.t);
    expect(names).toEqual(["x", "foo", "bar", "baz"]);
  });
});
