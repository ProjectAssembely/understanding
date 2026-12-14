// The words a marked JavaScript file uses to report its calls (see js_instrument.py), and the
// record they build: the same calls, in the same shape, as the Python recorder's.
//
// It runs inside the program being watched (under Node, or in the browser sandbox), so it uses
// nothing but the language itself. makeRecorder(now) returns the object a marked file finds at
// globalThis.__understanding_rec:
//   f(file, table)   registers a file's functions; returns the number of the first
//   s(fn, args)      a call starts; returns its number (-1 once the record is full)
//   r(k, value)      it returns VALUE
//   x(k, error)      it throws
//   e(k)             it is over
//   p(k, value)      it pauses at an await or a yield; w(k, value) it resumes
// drain() hands over what happened since the last drain, as the live stream's lines;
// result(command, outcome) is the whole record.
"use strict";
(function (root) {
  var MAX_CALLS = 20000;
  var TEXT = 160;

  function cut(text, n) {
    return text.length <= n ? text : text.slice(0, n - 1) + "…";
  }

  /** A short, safe text for a value; a getter or proxy that throws is never let through. */
  function short(value) {
    try {
      return cut(show(value, 2), TEXT);
    } catch (err) {
      return "<value>";
    }
  }

  function show(v, depth) {
    var t = typeof v;
    if (v === null) return "null";
    if (t === "undefined") return "undefined";
    if (t === "string") return JSON.stringify(cut(v, 80));
    if (t === "number" || t === "boolean") return String(v);
    if (t === "bigint") return String(v) + "n";
    if (t === "symbol") return v.toString();
    if (t === "function") return "[Function " + (v.name || "anonymous") + "]";
    if (v instanceof Error) return v.name + ": " + cut(String(v.message), 80);
    if (typeof v.then === "function") return "Promise";
    if (depth <= 0) return Array.isArray(v) ? "[…]" : "{…}";
    if (Array.isArray(v)) {
      var items = v.slice(0, 6).map(function (x) {
        return show(x, depth - 1);
      });
      if (v.length > 6) items.push("…");
      return "[" + items.join(", ") + "]";
    }
    if (v instanceof Map) return "Map(" + v.size + ")";
    if (v instanceof Set) return "Set(" + v.size + ")";
    if (v instanceof Date) return "Date(" + (isNaN(v) ? "invalid" : v.toISOString()) + ")";
    var proto = Object.getPrototypeOf(v);
    var cls = proto && proto.constructor && proto.constructor.name;
    var keys = Object.keys(v);
    var parts = keys.slice(0, 6).map(function (k) {
      return k + ": " + show(v[k], depth - 1);
    });
    if (keys.length > 6) parts.push("…");
    var body = "{" + parts.join(", ") + "}";
    return cls && cls !== "Object" ? cls + " " + body : body;
  }

  function makeRecorder(now) {
    var t0 = now();
    var fns = [];
    var calls = [];
    var ended = [];
    var lines = [];
    var current = null;
    var dropped = 0;
    function us() {
      return Math.round((now() - t0) * 1000);
    }
    var rec = {
      calls: calls,
      f: function (file, table) {
        var base = fns.length;
        for (var i = 0; i < table.length; i++) {
          fns.push({ file: file, name: table[i][0], line: table[i][1], params: table[i][2] });
        }
        return base;
      },
      s: function (fn, args) {
        if (calls.length >= MAX_CALLS) {
          dropped++;
          return -1;
        }
        var f = fns[fn];
        var shown = [];
        for (var i = 0; i < f.params.length && i < args.length; i++) {
          var label = f.params[i];
          if (label === "this") continue;
          shown.push((label.charAt(0) === "." ? label.slice(3) : label) + "=" + short(args[i]));
        }
        var k = calls.length;
        var call = {
          file: f.file,
          name: f.name,
          line: f.line,
          parent: current,
          t: us(),
          dt: null,
          args: cut(shown.join(", "), 2 * TEXT),
          back: current,
        };
        calls.push(call);
        lines.push({ c: k, file: call.file, name: call.name, line: call.line, parent: call.parent, t: call.t, args: call.args });
        current = k;
        if (rec.tick) rec.tick();
        return k;
      },
      r: function (k, value) {
        if (k >= 0 && calls[k].result === undefined) calls[k].result = short(value);
        return value;
      },
      x: function (k, err) {
        if (k < 0) return;
        if (current !== k) {
          // it resumed into its catch after an await that threw
          calls[k].back = current;
          current = k;
        }
        var text;
        try {
          text = err && err.name ? err.name + ": " + err.message : "throw " + short(err);
        } catch (e2) {
          text = "an error";
        }
        calls[k].error = cut(String(text), TEXT);
      },
      e: function (k) {
        if (k < 0) return;
        var c = calls[k];
        if (c.dt !== null) return;
        c.dt = us() - c.t;
        if (c.result === undefined && !c.error) c.result = "undefined";
        current = c.back;
        ended.push(k);
        var item = { e: k, dt: c.dt };
        if (c.error) item.error = c.error;
        lines.push(item);
      },
      p: function (k, value) {
        if (k >= 0 && current === k) current = calls[k].back;
        return value;
      },
      w: function (k, value) {
        if (k >= 0 && current !== k) {
          calls[k].back = current;
          current = k;
        }
        return value;
      },
      drain: function () {
        var out = lines;
        lines = [];
        return out;
      },
      result: function (command, outcome) {
        var end = us();
        var out = calls.map(function (c) {
          var o = { file: c.file, name: c.name, line: c.line, parent: c.parent, t: c.t, dt: c.dt, args: c.args };
          if (c.error) o.error = c.error;
          else if (c.result !== undefined) o.result = c.result;
          if (c.dt === null) {
            o.dt = end - c.t;
            o.open = true;
          }
          return o;
        });
        return { command: command, outcome: outcome, duration_us: end, dropped: dropped, calls: out };
      },
    };
    return rec;
  }

  makeRecorder.short = short;
  if (typeof module === "object" && module.exports) module.exports = makeRecorder;
  else root.makeUnderstandingRecorder = makeRecorder;
})(typeof globalThis !== "undefined" ? globalThis : this);
