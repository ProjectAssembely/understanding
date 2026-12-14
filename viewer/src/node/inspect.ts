/* eslint-disable @typescript-eslint/no-explicit-any */
// util.inspect and util.format, close enough to Node's that what a program prints with
// console.log reads the same on the monitor as in a terminal.

export interface InspectOptions {
  depth?: number;
  breakLength?: number;
  showHidden?: boolean;
  colors?: boolean;
  compact?: boolean | number;
  sorted?: boolean;
  maxArrayLength?: number;
  maxStringLength?: number;
}

export const custom = Symbol.for("nodejs.util.inspect.custom");

const IDENT = /^[A-Za-z_$][\w$]*$/;

function quote(s: string): string {
  const q = !s.includes("'") ? "'" : !s.includes('"') ? '"' : !s.includes("`") ? "`" : "'";
  const body = s
    .replace(/\\/g, "\\\\")
    .replace(/\n/g, "\\n")
    .replace(/\t/g, "\\t")
    .replace(/\r/g, "\\r")
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, (c) => "\\x" + c.charCodeAt(0).toString(16).padStart(2, "0"));
  return q + (q === "'" ? body.replace(/'/g, "\\'") : body) + q;
}

function key(k: string | symbol): string {
  if (typeof k === "symbol") return `[${k.toString()}]`;
  return IDENT.test(k) ? k : quote(k);
}

function className(v: any): string | null {
  const proto = Object.getPrototypeOf(v);
  if (proto === null) return "[Object: null prototype]";
  const name = proto?.constructor?.name;
  return typeof name === "string" ? name : null;
}

function fnText(f: (...a: unknown[]) => unknown): string {
  const src = Function.prototype.toString.call(f);
  const isClass = /^class\b/.test(src);
  const kind = isClass ? "class" : (f as any)[Symbol.toStringTag] === "AsyncFunction" ? "AsyncFunction" : "Function";
  if (isClass) {
    const ext = Object.getPrototypeOf(f);
    return `[class ${f.name || "(anonymous)"}${ext && ext.name ? ` extends ${ext.name}` : ""}]`;
  }
  return f.name ? `[${kind}: ${f.name}]` : `[${kind} (anonymous)]`;
}

export function inspect(value: unknown, opts: InspectOptions | boolean = {}): string {
  const o: InspectOptions = typeof opts === "boolean" ? { showHidden: opts } : opts ?? {};
  const depth = o.depth === undefined ? 2 : o.depth === null ? Infinity : o.depth;
  const breakLength = o.breakLength ?? 80;
  const maxArray = o.maxArrayLength ?? 100;
  const seen: any[] = [];
  const circular = new Map<any, number>();

  const fmt = (v: any, level: number, top: boolean): string => {
    switch (typeof v) {
      case "string":
        return top ? v : quote(o.maxStringLength && v.length > o.maxStringLength ? v.slice(0, o.maxStringLength) + "..." : v);
      case "number":
        return Object.is(v, -0) ? "-0" : String(v);
      case "bigint":
        return `${v}n`;
      case "boolean":
        return String(v);
      case "undefined":
        return "undefined";
      case "symbol":
        return v.toString();
      case "function":
        if (!Object.keys(v).length || level > depth) return fnText(v);
        break;
    }
    if (v === null) return "null";
    if (seen.includes(v)) {
      if (!circular.has(v)) circular.set(v, circular.size + 1);
      return `[Circular *${circular.get(v)}]`;
    }
    if (typeof v[custom] === "function" && v[custom] !== inspect) {
      try {
        const r = v[custom](depth - level, { ...o, stylize: (s: string) => s }, inspect);
        if (r !== v) return typeof r === "string" ? r : fmt(r, level, false);
      } catch {
        /* fall through to the plain view */
      }
    }
    if (v instanceof Error) {
      const stack = typeof v.stack === "string" && v.stack ? v.stack : `${v.name}: ${v.message}`;
      const extra = Object.keys(v).filter((k) => k !== "stack" && k !== "message");
      if (!extra.length || level > depth) return level ? stack.replace(/\n/g, "\n" + "  ".repeat(level)) : stack;
      seen.push(v);
      const parts = extra.map((k) => `${key(k)}: ${fmt((v as any)[k], level + 1, false)}`);
      seen.pop();
      return `${stack} {\n  ${parts.join(",\n  ")}\n}`;
    }
    if (v instanceof Date) return isNaN(v.getTime()) ? "Invalid Date" : v.toISOString();
    if (v instanceof RegExp) return String(v);
    if (typeof v.then === "function" && v instanceof Promise) return "Promise { <pending> }";
    if (v instanceof WeakMap) return "WeakMap { <items unknown> }";
    if (v instanceof WeakSet) return "WeakSet { <items unknown> }";
    const isArr = Array.isArray(v);
    const typed = ArrayBuffer.isView(v) && !(v instanceof DataView);
    const name = typeof v === "function" ? fnText(v) : className(v);
    let prefix = "";
    let entries: string[] = [];
    let open = "{";
    let close = "}";
    const isBuffer = typed && name === "Buffer";

    if (level > depth) {
      if (isArr) return "[Array]";
      if (v instanceof Map) return "[Map]";
      if (v instanceof Set) return "[Set]";
      return `[${name && name !== "Object" ? name : "Object"}]`;
    }
    seen.push(v);
    try {
      if (isBuffer) {
        const bytes = Array.from(v as Uint8Array).slice(0, 50).map((b) => b.toString(16).padStart(2, "0"));
        return `<Buffer${bytes.length ? " " + bytes.join(" ") : ""}${(v as Uint8Array).length > 50 ? ` ... ${(v as Uint8Array).length - 50} more bytes` : ""}>`;
      }
      if (isArr || typed) {
        const arr = v as ArrayLike<unknown>;
        open = "[";
        close = "]";
        if (!isArr || name !== "Array") prefix = `${name}(${arr.length}) `;
        let holes = 0;
        const n = Math.min(arr.length, maxArray);
        for (let i = 0; i < n; i++) {
          if (isArr && !(i in (arr as unknown[]))) {
            holes++;
            continue;
          }
          if (holes) {
            entries.push(`<${holes} empty item${holes > 1 ? "s" : ""}>`);
            holes = 0;
          }
          entries.push(fmt(arr[i], level + 1, false));
        }
        if (holes) entries.push(`<${holes} empty item${holes > 1 ? "s" : ""}>`);
        if (arr.length > maxArray) entries.push(`... ${arr.length - maxArray} more item${arr.length - maxArray > 1 ? "s" : ""}`);
        if (isArr) for (const k of Object.keys(v)) if (!/^\d+$/.test(k)) entries.push(`${key(k)}: ${fmt((v as any)[k], level + 1, false)}`);
      } else if (v instanceof Map) {
        prefix = `${name === "Map" ? "Map" : name}(${v.size}) `;
        let i = 0;
        for (const [k, x] of v) {
          if (i++ >= maxArray) {
            entries.push(`... ${v.size - maxArray} more items`);
            break;
          }
          entries.push(`${fmt(k, level + 1, false)} => ${fmt(x, level + 1, false)}`);
        }
      } else if (v instanceof Set) {
        prefix = `${name === "Set" ? "Set" : name}(${v.size}) `;
        let i = 0;
        for (const x of v) {
          if (i++ >= maxArray) {
            entries.push(`... ${v.size - maxArray} more items`);
            break;
          }
          entries.push(fmt(x, level + 1, false));
        }
      } else {
        if (typeof v === "function") prefix = name + " ";
        else if (name === "[Object: null prototype]") prefix = name + " ";
        else if (name && name !== "Object") prefix = name + " ";
        const tag = v[Symbol.toStringTag];
        if (typeof tag === "string" && tag && tag !== name) prefix = `${prefix ? prefix.trim() + " " : "Object "}[${tag}] `;
        const keys: (string | symbol)[] = [...Object.keys(v), ...Object.getOwnPropertySymbols(v).filter((s) => Object.getOwnPropertyDescriptor(v, s)?.enumerable)];
        if (o.sorted) keys.sort();
        for (const k of keys) {
          const d = Object.getOwnPropertyDescriptor(v, k);
          if (d && (d.get || d.set)) entries.push(`${key(k)}: ${d.get && d.set ? "[Getter/Setter]" : d.get ? "[Getter]" : "[Setter]"}`);
          else entries.push(`${key(k)}: ${fmt(v[k as any], level + 1, false)}`);
        }
        if (!entries.length) {
          if (typeof v === "function") return name ?? "[Function]";
          return `${prefix}{}`;
        }
      }
    } finally {
      seen.pop();
    }
    const ref = circular.has(v) ? `<ref *${circular.get(v)}> ` : "";
    if (!entries.length) return `${ref}${prefix}${open}${close}`;
    const start = `${ref}${prefix}${open}`;
    const flat = `${start} ${entries.join(", ")} ${close}`;
    const indent = "  ".repeat(level + 1);
    if (flat.length + level * 2 <= breakLength - 8 && !flat.includes("\n")) return flat;
    // long arrays of short items go in columns, like Node's
    if ((isArr || typed) && entries.length > 6 && entries.every((e) => e.length <= 6)) {
      const width = Math.max(...entries.map((e) => e.length)) + 2;
      const per = Math.max(1, Math.min(16, Math.floor((breakLength - indent.length) / width)));
      const rows: string[] = [];
      for (let i = 0; i < entries.length; i += per) rows.push(entries.slice(i, i + per).map((e, j) => (j < per - 1 && i + j < entries.length - 1 ? (e + ",").padEnd(width) : e + (i + j < entries.length - 1 ? "," : ""))).join("").trimEnd());
      return `${start}\n${indent}${rows.join("\n" + indent)}\n${"  ".repeat(level)}${close}`;
    }
    return `${start}\n${indent}${entries.join(",\n" + indent)}\n${"  ".repeat(level)}${close}`;
  };
  return fmt(value, 0, false);
}
inspect.custom = custom;
inspect.defaultOptions = { depth: 2 };

/** util.format: printf-style %s %d %i %f %j %o %O %c %%, then the rest separated by spaces. */
export function format(...args: unknown[]): string {
  const first = args[0];
  let rest = args.slice(1);
  let out = "";
  if (typeof first === "string") {
    let i = 0;
    out = first.replace(/%([sdifjoOc%])/g, (m, f: string) => {
      if (f === "%") return "%";
      if (i >= rest.length) return m;
      const a = rest[i++];
      switch (f) {
        case "s":
          return typeof a === "string" ? a : typeof a === "bigint" ? `${a}n` : typeof a === "object" && a !== null ? inspect(a, { depth: 1 }) : String(a);
        case "d":
        case "i": {
          if (typeof a === "bigint") return `${a}n`;
          const n = Number(a);
          return String(f === "i" ? Math.trunc(n) : n);
        }
        case "f":
          return String(parseFloat(String(a)));
        case "j":
          try {
            return JSON.stringify(a);
          } catch {
            return "[Circular]";
          }
        case "o":
          return inspect(a, { showHidden: true, depth: 4 });
        case "O":
          return inspect(a);
        case "c":
          return "";
      }
      return m;
    });
    rest = rest.slice(i);
  } else if (args.length) {
    out = inspect(first);
  }
  for (const a of rest) out += " " + (typeof a === "string" ? a : inspect(a));
  return out;
}
