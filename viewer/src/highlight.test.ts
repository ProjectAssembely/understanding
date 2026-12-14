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

const kindsIn = (lang: string, line: string) =>
  highlight([line], lang)[0].filter((t) => t.k).map((t) => `${t.k}:${t.t.trim()}`);

describe("C-style languages", () => {
  it("Go: keywords, the func name after a receiver, built-ins and comments", () => {
    expect(kindsIn("go", "func (s *Server) Serve(l net.Listener) error { // go")).toEqual([
      "kw:func", "name:s", "op:*", "name:Server", "def:Serve", "name:l", "name:net", "name:Listener", "bi:error", "com:// go",
    ]);
    expect(kindsIn("go", "type Config struct {")).toEqual(["kw:type", "def:Config", "kw:struct"]);
  });
  it("Go: raw strings span lines and take no escapes", () => {
    const out = highlight(["x := `a\\", "b` + 1"], "go");
    expect(out[0][out[0].length - 1]).toEqual({ t: "`a\\", k: "str" });
    expect(out[1][0]).toEqual({ t: "b`", k: "str" });
    expect(out[1].map((t) => t.k)).toContain("num");
  });
  it("Rust: fn names, macros, attributes, lifetimes and raw strings", () => {
    expect(kindsIn("rust", "#[derive(Debug)]")).toEqual(["dec:#[derive(Debug)]"]);
    expect(kindsIn("rust", "pub fn run<'a>(&self, s: &'a str) {")).toEqual([
      "kw:pub", "kw:fn", "def:run", "op:<", "name:'a", "op:>", "op:&", "self:self", "name:s", "op::",
      "op:&", "name:'a", "bi:str", ]);
    expect(kindsIn("rust", `println!("{}", r#"a "b""#);`)).toEqual([
      "bi:println", "op:!", `str:"{}"`, `str:r#"a "b""#`, ]);
    expect(kindsIn("rust", "let c = 'x';")).toEqual(["kw:let", "name:c", "op:=", "str:'x'"]);
  });
  it("Java: annotations, class names, this and block comments across lines", () => {
    expect(kindsIn("java", "@Override public String toString() {")).toEqual([
      "dec:@Override", "kw:public", "bi:String", "name:toString", ]);
    expect(kindsIn("java", "class Parser extends Base {")).toEqual(["kw:class", "def:Parser", "kw:extends", "name:Base"]);
    const out = highlight(["/** Start", " * still inside", " */ int x = this.y;"], "java");
    expect(out[1].every((t) => t.k === "com")).toBe(true);
    expect(out[2][0]).toEqual({ t: " */", k: "com" });
    expect(out[2].map((t) => t.k)).toContain("self");
  });
  it("JavaScript: // is a comment, not an operator; templates span lines", () => {
    expect(kindsIn("javascript", "const f = async function load(url) { // get")).toEqual([
      "kw:const", "name:f", "op:=", "kw:async", "kw:function", "def:load", "name:url", "com:// get",
    ]);
    const out = highlight(["s = `a ${x}", "b`;"], "javascript");
    expect(out[1][0]).toEqual({ t: "b`", k: "str" });
  });
  it("keeps the text unchanged in every language", () => {
    const src = ["fn main() { let s = r\"x\"; } // ok", "/* a", "b */ 'c' `d` @E #[f]"];
    for (const lang of ["go", "rust", "java", "javascript"])
      expect(highlight(src, lang).map((l) => l.map((t) => t.t).join(""))).toEqual(src);
  });
});
