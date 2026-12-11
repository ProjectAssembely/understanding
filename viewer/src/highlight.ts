// A small Python highlighter for the code panel: keywords, strings, comments, numbers,
// decorators, built-ins and the names that def/class introduce. It works line by line and
// carries open triple-quoted strings across lines. No dependency, no HTML strings: it returns
// tokens that React renders as text.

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

/** Tokens for each line. `open` is the triple quote still open from earlier lines, if any. */
export function highlight(lines: string[]): Tok[][] {
  let open: string | null = null;
  let afterDefClass = false;
  return lines.map((line) => {
    const out: Tok[] = [];
    const push = (t: string, k: TokKind) => {
      if (!t) return;
      const last = out[out.length - 1];
      // names stay separate tokens, so each word can be clicked on its own
      if (last && last.k === k && k !== "name" && k !== "kw" && k !== "bi" && k !== "self" && k !== "def") last.t += t;
      else out.push({ t, k });
    };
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
