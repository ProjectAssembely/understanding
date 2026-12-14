// A small highlighter for the code panel: keywords, strings, comments, numbers, decorators,
// built-ins and the names that def/class/func/fn introduce. Python has its own mode; JavaScript,
// TypeScript, Go, Rust and Java share a C-style mode (// and /* */ comments, backtick and raw
// strings). It works line by line and carries open strings and block comments across lines.
// No dependency, no HTML strings: it returns tokens that React renders as text.

export type TokKind = "kw" | "str" | "com" | "num" | "dec" | "def" | "bi" | "self" | "op" | "name" | "";
export interface Tok {
  t: string;
  k: TokKind;
}

const KW = new Set(
  ("False None True and as assert async await break class continue def del elif else except " +
    "finally for from global if import in is lambda nonlocal not or pass raise return try while " +
    "with yield match case").split(" "),
);
const BI = new Set(
  ("print len range list dict set tuple str int float bool bytes object type isinstance " +
    "issubclass super open iter next enumerate zip map filter sorted reversed min max sum any all " +
    "getattr setattr hasattr callable repr hash id vars dir format Exception ValueError TypeError " +
    "KeyError IndexError AttributeError RuntimeError NotImplementedError OSError StopIteration " +
    "staticmethod classmethod property").split(" "),
);

const STR_START = /^([rRbBuUfF]{0,2})('''|"""|'|")/;
const NUM = /^(0[xX][0-9a-fA-F_]+|0[oO][0-7_]+|0[bB][01_]+|\d[\d_]*\.?[\d_]*(?:[eE][+-]?\d+)?j?|\.\d[\d_]*(?:[eE][+-]?\d+)?j?)/;
const NAME = /^[A-Za-z_][A-Za-z0-9_]*/;

/** Adds a token, joining it to the one before when both are plain text, strings or comments. */
function pusher(out: Tok[]) {
  return (t: string, k: TokKind) => {
    if (!t) return;
    const last = out[out.length - 1];
    // names stay separate tokens, so each word can be clicked on its own
    if (last && last.k === k && k !== "name" && k !== "kw" && k !== "bi" && k !== "self" && k !== "def") last.t += t;
    else out.push({ t, k });
  };
}

/** Find where a string that opened with `q` closes in `s` from `i`, honouring escapes. */
function closeAt(s: string, i: number, q: string, raw: boolean): number {
  while (i < s.length) {
    if (s[i] === "\\" && !raw) {
      i += 2;
      continue;
    }
    if (s.startsWith(q, i)) return i + q.length;
    i++;
  }
  return -1;
}

/** Tokens for each line, for code in `lang` (a node's language; Python when unknown). */
export function highlight(lines: string[], lang?: string | null): Tok[][] {
  const c = C_LANGS[lang ?? ""];
  return c ? highlightC(lines, c) : highlightPython(lines);
}

/** Python: `open` is the triple quote still open from earlier lines, if any. */
function highlightPython(lines: string[]): Tok[][] {
  let open: string | null = null;
  let afterDefClass = false;
  return lines.map((line) => {
    const out: Tok[] = [];
    const push = pusher(out);
    let i = 0;
    if (open) {
      const end = closeAt(line, 0, open, false);
      if (end < 0) {
        push(line, "str");
        return out;
      }
      push(line.slice(0, end), "str");
      i = end;
      open = null;
    }
    while (i < line.length) {
      const rest = line.slice(i);
      const c = rest[0];
      if (c === "#") {
        push(rest, "com");
        break;
      }
      const sm = STR_START.exec(rest);
      if (sm && (sm[1] === "" || /^[rRbBuUfF]+$/.test(sm[1]))) {
        const q = sm[2];
        const start = sm[0].length;
        const raw = /[rR]/.test(sm[1]);
        const end = closeAt(rest, start, q, raw);
        if (end < 0) {
          push(rest, "str");
          if (q.length === 3) open = q;
          break;
        }
        push(rest.slice(0, end), "str");
        i += end;
        continue;
      }
      if (c === "@" && out.every((t) => !t.t.trim())) {
        const m = /^@[\w.]+/.exec(rest);
        if (m) {
          push(m[0], "dec");
          i += m[0].length;
          continue;
        }
      }
      const nm = NAME.exec(rest);
      if (nm) {
        const w = nm[0];
        if (afterDefClass) {
          push(w, "def");
          afterDefClass = false;
        } else if (KW.has(w)) {
          push(w, "kw");
          if (w === "def" || w === "class") afterDefClass = true;
        } else if (w === "self" || w === "cls") push(w, "self");
        else if (BI.has(w)) push(w, "bi");
        else push(w, "name");
        i += w.length;
        continue;
      }
      const num = NUM.exec(rest);
      if (num && /[\d.]/.test(c)) {
        push(num[0], "num");
        i += num[0].length;
        continue;
      }
      push(c, /[=+\-*/%<>!&|^~:]/.test(c) ? "op" : "");
      i++;
    }
    return out;
  });
}

// ---------------------------------------------------------------------------------------------
// C-style languages

interface CLang {
  kw: Set<string>;
  bi: Set<string>;
  /** words after which the next name is the one being defined */
  defs: Set<string>;
  self: Set<string>;
  /** backtick strings that may span lines (JS templates, Go raw strings) */
  backtick: boolean;
  /** `@Name` annotations or decorators (Java, TypeScript) */
  at: boolean;
  /** `#[attr]` attributes and r"..." / r#"..."# raw strings, 'a lifetimes (Rust) */
  rust: boolean;
}

const words = (s: string) => new Set(s.split(/\s+/).filter(Boolean));

const JS: CLang = {
  kw: words(
    "async await break case catch class const continue debugger default delete do else export extends " +
      "finally for from function get if import in instanceof let new of return set static super switch " +
      "throw try typeof var void while with yield true false null undefined " +
      "interface type enum implements private protected public readonly abstract declare namespace as keyof",
  ),
  bi: words(
    "console Object Array String Number Boolean Promise Map Set JSON Math Date Error TypeError RegExp " +
      "Symbol require module exports process globalThis window document parseInt parseFloat setTimeout",
  ),
  defs: words("function class interface type enum"),
  self: words("this"),
  backtick: true,
  at: true,
  rust: false,
};

const GO: CLang = {
  kw: words(
    "break case chan const continue default defer else fallthrough for func go goto if import interface " +
      "map package range return select struct switch type var true false nil iota",
  ),
  bi: words(
    "append cap clear close complex copy delete imag len make max min new panic print println real recover " +
      "bool byte error float32 float64 int int8 int16 int32 int64 rune string uint uint8 uint16 uint32 uint64 uintptr any",
  ),
  defs: words("func type"),
  self: words(""),
  backtick: true,
  at: false,
  rust: false,
};

const RUST: CLang = {
  kw: words(
    "as async await break const continue crate dyn else enum extern false fn for if impl in let loop match " +
      "mod move mut pub ref return static struct super trait true type unsafe use where while",
  ),
  bi: words(
    "Some None Ok Err Option Result Vec String Box Rc Arc HashMap HashSet BTreeMap str bool char i8 i16 i32 " +
      "i64 i128 isize u8 u16 u32 u64 u128 usize f32 f64 println print eprintln format vec panic assert assert_eq write writeln",
  ),
  defs: words("fn struct enum trait type mod union"),
  self: words("self Self"),
  backtick: false,
  at: false,
  rust: true,
};

const JAVA: CLang = {
  kw: words(
    "abstract assert boolean break byte case catch char class const continue default do double else enum " +
      "extends final finally float for goto if implements import instanceof int interface long native new " +
      "package private protected public return short static strictfp super switch synchronized throw throws " +
      "transient try void volatile while var record yield true false null",
  ),
  bi: words(
    "String Object System Integer Long Double Boolean Character List Map Set ArrayList HashMap HashSet " +
      "Optional Exception RuntimeException IllegalArgumentException IllegalStateException Math Arrays Collections",
  ),
  defs: words("class interface enum record"),
  self: words("this"),
  backtick: false,
  at: true,
  rust: false,
};

const C_LANGS: Record<string, CLang> = { javascript: JS, typescript: JS, go: GO, rust: RUST, java: JAVA };

const C_NUM = /^(0[xX][0-9a-fA-F_]+|0[oO][0-7_]+|0[bB][01_]+|\d[\d_]*\.?[\d_]*(?:[eE][+-]?\d+)?[a-zA-Z0-9]*|\.\d[\d_]*(?:[eE][+-]?\d+)?)/;

/** Find where a string closes in `s` from `i`; `q` is the closing text. */
function closeC(s: string, i: number, q: string, escapes: boolean): number {
  return closeAt(s, i, q, !escapes);
}

function highlightC(lines: string[], L: CLang): Tok[][] {
  // what is still open from earlier lines: a block comment, or a string with its closing text
  let open: { k: "com" | "str"; close: string; escapes: boolean } | null = null;
  // the keyword whose name comes next (function, fn, class, ...), if any
  let afterDef: string | null = null;
  return lines.map((line) => {
    const out: Tok[] = [];
    const push = pusher(out);
    afterDef = null;
    let i = 0;
    if (open) {
      const end = closeC(line, 0, open.close, open.escapes);
      if (end < 0) {
        push(line, open.k);
        return out;
      }
      push(line.slice(0, end), open.k);
      i = end;
      open = null;
    }
    while (i < line.length) {
      const rest = line.slice(i);
      const ch = rest[0];
      if (rest.startsWith("//")) {
        push(rest, "com");
        break;
      }
      if (rest.startsWith("/*")) {
        const end = closeC(rest, 2, "*/", false);
        if (end < 0) {
          push(rest, "com");
          open = { k: "com", close: "*/", escapes: false };
          break;
        }
        push(rest.slice(0, end), "com");
        i += end;
        continue;
      }
      // Rust raw strings: r"...", r#"..."#, br"..."
      const raw = L.rust ? /^b?r(#*)"/.exec(rest) : null;
      if (raw) {
        const close = `"${raw[1]}`;
        const end = closeC(rest, raw[0].length, close, false);
        if (end < 0) {
          push(rest, "str");
          open = { k: "str", close, escapes: false };
          break;
        }
        push(rest.slice(0, end), "str");
        i += end;
        continue;
      }
      if (ch === '"' || (ch === "`" && L.backtick) || (L.rust && /^b"/.test(rest))) {
        const start = ch === "b" ? 2 : 1;
        const close = ch === "`" ? "`" : '"';
        // Go raw strings take no escapes; JS templates and Rust strings may span lines
        const escapes = !(ch === "`" && L === GO);
        const end = closeC(rest, start, close, escapes);
        if (end < 0) {
          push(rest, "str");
          if (close === "`" || L.rust) open = { k: "str", close, escapes };
          break;
        }
        push(rest.slice(0, end), "str");
        i += end;
        continue;
      }
      if (ch === "'") {
        // Rust lifetimes ('a) are names; everything else quoted with ' is a string or char
        const lifetime = L.rust ? /^'[A-Za-z_]\w*(?!')/.exec(rest) : null;
        if (lifetime) {
          push(lifetime[0], "name");
          i += lifetime[0].length;
          continue;
        }
        const end = closeC(rest, 1, "'", true);
        const stop = end < 0 ? rest.length : end;
        push(rest.slice(0, stop), "str");
        i += stop;
        continue;
      }
      if (L.rust && /^#!?\[/.test(rest)) {
        const end = rest.indexOf("]");
        const t = end < 0 ? rest : rest.slice(0, end + 1);
        push(t, "dec");
        i += t.length;
        continue;
      }
      if (L.at && ch === "@") {
        const m = /^@[A-Za-z_][\w.]*/.exec(rest);
        if (m) {
          push(m[0], "dec");
          i += m[0].length;
          continue;
        }
      }
      const nm = /^[A-Za-z_$][A-Za-z0-9_$]*/.exec(rest);
      if (nm) {
        const w = nm[0];
        // Rust macros: println!, vec!
        const macro = L.rust && rest[w.length] === "!" && rest[w.length + 1] !== "=";
        // Go's func may have a receiver first, func (s *Server) Serve(: the name is the word before "(" or "["
        const goFunc = afterDef === "func" && L === GO;
        if (afterDef && !L.kw.has(w) && (!goFunc || /^[([]/.test(rest.slice(w.length)))) {
          push(w, "def");
          afterDef = null;
        } else if (L.self.has(w)) push(w, "self");
        else if (L.kw.has(w)) {
          push(w, "kw");
          if (L.defs.has(w)) afterDef = w;
        } else if (L.bi.has(w) || macro) push(w, "bi");
        else push(w, "name");
        i += w.length;
        continue;
      }
      const num = C_NUM.exec(rest);
      if (num && /[\d.]/.test(ch)) {
        push(num[0], "num");
        i += num[0].length;
        continue;
      }
      if (afterDef === "func" && L === GO ? ch === "{" : afterDef && ch !== " " && ch !== "*") afterDef = null;
      push(ch, /[=+\-*/%<>!&|^~:?]/.test(ch) ? "op" : "");
      i++;
    }
    return out;
  });
}
