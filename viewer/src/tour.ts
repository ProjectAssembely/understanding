// A guided tour told as one story: what the repo is for, how it is laid out, where the work
// starts, then the work followed step by step to where it ends, where it touches the outside
// world, and a recap. Each stop builds on the last and nothing is said twice. Built from the
// analysis alone; no model.
import type { CityMap } from "./city";
import type { Selection } from "./CityScene";
import type { Index } from "./model";
import { isTesty, overview } from "./overview";
import { firstSentence } from "./sentence";

/** What a stop does in the story (the chapter is the words shown for it). */
export type Role = "intro" | "parts" | "start" | "step" | "outside" | "hub" | "recap";

export interface Stop {
  role: Role;
  /** The part of the story this stop belongs to. */
  chapter: string;
  title: string;
  /** Paragraphs are separated by a blank line. */
  text: string;
  /** Where the camera goes: a place on the map, or the whole board. */
  at: Selection | "home";
  /** Before moving on, the reader may guess where the work goes next (see guessFor). */
  guess?: Guess;
}

/** A "where does the work go next?" question, built from the call graph alone. Guessing first
 *  and then seeing the answer makes people think about the code instead of only reading about it,
 *  which is what makes it stick. */
export interface Guess {
  /** The place the work goes next: the next stop. */
  answer: string;
  /** Up to three places to pick from, the answer among them, in a fixed shuffled order. */
  options: string[];
  /** The place the work is at now. */
  from: string;
}

/** How the story starts: a way in the code declares, a front door other programs call, or,
 *  failing both, the module the rest leans on most. */
export interface Start {
  id: string;
  how: "entry" | "door" | "hub";
  /** For an entry point: how it is run ("an installed command", "runs as a script", ...). */
  detail?: string;
  /** For an entry point: the kind the analyzer gave it (script, cli, main, http). */
  kind?: string;
}

const MAX_STEPS = 6;
const MAX_OUTSIDE = 2;

// ---- the call graph, without tests and outside libraries -------------------------------------

const testy = (index: Index, id: string) => isTesty(index.byId.get(id)?.path);
const own = (index: Index, id: string) => {
  const n = index.byId.get(id);
  return !!n && n.kind !== "external" && !isTesty(n.path);
};

/** The repo's own code a place calls, each once, in the order the calls appear in its source. */
export function callees(index: Index, id: string): string[] {
  const first = new Map<string, number>();
  for (const e of index.out.get(id) ?? []) {
    if (e.kind !== "calls" || e.target === id || !own(index, e.target)) continue;
    const line = e.evidence?.line ?? 0;
    if (!first.has(e.target) || line < first.get(e.target)!) first.set(e.target, line);
  }
  return [...first].sort((a, b) => a[1] - b[1]).map(([t]) => t);
}

const reachMemo = new WeakMap<Index, Map<string, number>>();
/** How much of the repo's own code a place reaches through its calls (itself not counted). */
export function reach(index: Index, id: string): number {
  let memo = reachMemo.get(index);
  if (!memo) reachMemo.set(index, (memo = new Map()));
  const known = memo.get(id);
  if (known !== undefined) return known;
  const seen = new Set([id]);
  const todo = [id];
  while (todo.length && seen.size < 5000) {
    for (const c of callees(index, todo.pop()!)) if (!seen.has(c)) (seen.add(c), todo.push(c));
  }
  memo.set(id, seen.size - 1);
  return seen.size - 1;
}

/** The work followed from `start`: at each step the call that leads to the most code, so the
 *  trail reads as one line (A hands to B, B hands to C) rather than doubling back. */
export function runPath(index: Index, start: string, max = MAX_STEPS + 1, onMap: (id: string) => boolean = () => true): string[] {
  const path = [start];
  const seen = new Set(path);
  let here = start;
  while (path.length < max) {
    const next = callees(index, here)
      .filter((c) => !seen.has(c) && onMap(c))
      .sort((a, b) => reach(index, b) - reach(index, a))[0];
    if (!next) break;
    path.push(next);
    seen.add(next);
    here = next;
  }
  return path;
}

/** Same order every time for the same places, but the answer isn't always first. */
const mix = (ids: string[]) => {
  const h = (x: string) => [...x].reduce((a, c) => (a * 31 + c.charCodeAt(0)) >>> 0, 7);
  return [...ids].sort((a, b) => h(a) - h(b) || a.localeCompare(b));
};

/** The question to ask at `from` when the trail goes on to `answer`: the other choices are other
 *  places `from` calls (the plausible wrong answers), then, if it calls too few, neighbours in
 *  the same file. No question when there is nothing real to choose between. */
export function guessFor(index: Index, from: string, answer: string, taken: Set<string>, onMap: (id: string) => boolean = () => true): Guess | undefined {
  const fine = (id: string) => id !== answer && id !== from && !taken.has(id) && onMap(id) && own(index, id);
  const others = callees(index, from)
    .filter(fine)
    .sort((a, b) => reach(index, b) - reach(index, a))
    .slice(0, 2);
  if (others.length < 2) {
    const parent = index.byId.get(from)?.parent;
    const near = index.analysis.nodes
      .filter((n) => n.kind === "function" && n.parent === parent && !others.includes(n.id) && fine(n.id))
      .map((n) => n.id)
      .sort((a, b) => reach(index, b) - reach(index, a));
    others.push(...near.slice(0, 2 - others.length));
  }
  if (!others.length) return undefined;
  return { answer, from, options: mix([answer, ...others]) };
}

/** What the reader is told after guessing `picked` (or skipping, when picked is null). */
export function guessReply(index: Index, g: Guess, picked: string | null): { right: boolean; text: string } {
  const name = (id: string) => `\`${index.byId.get(id)?.name ?? id}\``;
  const why = `Of everything ${name(g.from)} calls, ${name(g.answer)} leads on to the most code, so that's where the main work goes.`;
  if (picked === g.answer) return { right: true, text: `Yes, it's ${name(g.answer)}. ${why}` };
  if (picked === null) return { right: false, text: `It's ${name(g.answer)}. ${why}` };
  const called = callees(index, g.from).includes(picked);
  const aside = called
    ? `${name(g.from)} does call ${name(picked)} too, but it's a side trip: less work happens there.`
    : `${name(g.from)} doesn't call ${name(picked)} directly.`;
  return { right: false, text: `Not quite: it's ${name(g.answer)}. ${aside} ${why}` };
}

// ---- where the story starts -------------------------------------------------------------------

/** Files of test helpers shipped with the code (pytest plugins, test runners): not a front door. */
const HELPERS = /(^|\/)(testing|conftest|fixtures|_?pytest_?plugin)[^/]*$|(^|\/)testing\//;

const ENTRY_RANK: Record<string, number> = { script: 0, cli: 1, http: 2, main: 3 };

/** Where the story starts, shown as a pin on the map. */
export function startOf(index: Index, map: CityMap): Start | null {
  const onMap = (id: string) => map.buildingOf.has(id) || map.cityById.has(id);
  // ways in the code declares, outside tests and examples, that set real work going
  const entries = (index.analysis.entry_points ?? [])
    .filter((e) => onMap(e.node) && !testy(index, e.node))
    .map((e) => ({ e, r: reach(index, e.node) }))
    .sort((a, b) => (ENTRY_RANK[a.e.kind] ?? 9) - (ENTRY_RANK[b.e.kind] ?? 9) || b.r - a.r);
  // a front door: the public function that reaches the most of the repo's own code
  let door: { id: string; r: number } | null = null;
  for (const n of index.analysis.nodes) {
    if (n.kind !== "function" || n.name.startsWith("_") || !onMap(n.id) || isTesty(n.path) || HELPERS.test(n.path ?? "")) continue;
    const r = reach(index, n.id);
    if (!door || r > door.r) door = { id: n.id, r };
  }
  const entry = entries.find((x) => x.r >= 3 && (!door || x.r * 2 >= door.r));
  if (entry) return { id: entry.e.node, how: "entry", detail: entry.e.detail, kind: entry.e.kind };
  if (door && door.r >= 3) return { id: door.id, how: "door" };
  if (entries[0] && entries[0].r > 0) return { id: entries[0].e.node, how: "entry", detail: entries[0].e.detail, kind: entries[0].e.kind };
  const hub = overview(index, map).start.find((s) => s.why.startsWith("The hub") && onMap(s.id));
  if (hub) return { id: hub.id, how: "hub" };
  const city = map.cities.filter((c) => !c.external).sort((a, b) => b.buildings.length - a.buildings.length)[0];
  return city ? { id: city.id, how: "hub" } : null;
}

/** Where the story starts, as the id of the place under the pin. */
export function startPlace(index: Index, map: CityMap): string | null {
  return startOf(index, map)?.id ?? null;
}

// ---- words ------------------------------------------------------------------------------------

const clip = (s: string, n = 180) => (s.length > n ? `${s.slice(0, n - 1).replace(/\s+\S*$/, "")}…` : s);
const list = (xs: string[]) => (xs.length <= 1 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`);
const plural = (n: number, w: string) => `${n} ${n === 1 ? w : `${w}s`}`;
const sentence = (s: string) => {
  const t = s.trim();
  return t && !/[.!?…]$/.test(t) ? `${t}.` : t;
};

/** Sphinx and reST markup as plain text: :class:`Request <Request>` and ``x`` become `Request`, `x`. */
const plainMarkup = (s: string) =>
  s
    .replace(/:[a-z:]+:`~?([^`<]+?)(?:\s*<[^>]+>)?`/g, "`$1`")
    .replace(/``([^`]+)``/g, "`$1`");

/** A docstring's opening sentence, without reStructuredText underlines or a restated name. */
export function cleanDoc(doc: string | null | undefined, name?: string): string {
  if (!doc) return "";
  const lines = doc
    .split("\n")
    .map((l) => l.replace(/\s*[~=\-^#*]{3,}\s*$/, "").trim())
    .filter((l) => l && !/^[~=\-*^#`'"_+.]{3,}$/.test(l));
  const bare = (x: string) => x.replace(/[`:]/g, "").trim().toLowerCase();
  const me = name ? bare(name) : "";
  if (me && lines[0] && (bare(lines[0]) === me || bare(lines[0]).endsWith(`.${me}`) || me.endsWith(`.${bare(lines[0])}`))) lines.shift();
  let text = plainMarkup(lines.join(" ").replace(/\s+/g, " ").trim());
  // "Name: does this" -> "Does this"
  if (me && text.toLowerCase().startsWith(`${me}:`)) text = text.slice(me.length + 1).trim().replace(/^./, (x) => x.toUpperCase());
  return text ? sentence(clip(firstSentence(text), 160)) : "";
}

/** Whole sentences from the start of `text`, up to about `n` characters. */
const sentences = (text: string, n: number) => {
  const parts = text.match(/[^.!?]+[.!?]+(\s|$)|[^.!?]+$/g) ?? [text];
  let out = "";
  for (const p of parts) {
    if (out && out.length + p.length > n) break;
    out += p;
  }
  return sentence(clip(out.trim(), n + 40));
};

/** A few words for each kind of outside contact, short enough to write on a drawing. */
export const EFFECT_SHORT: Record<string, string> = {
  fs: "files on disk",
  network: "the network",
  process: "other programs",
  env: "settings",
  input: "what you type",
  code: "code loaded by name",
};

const EFFECT: Record<string, string> = {
  fs: "reads or writes files on the disk",
  network: "talks to other computers over the network",
  process: "starts other programs",
  env: "reads settings from the environment",
  input: "reads what the person using it types or passes in",
  code: "loads other code by name while it runs",
};
export const effectWords = (cat: string) => EFFECT[cat] ?? `reaches outside itself (${cat.replace(/_/g, " ")})`;

// ---- the story --------------------------------------------------------------------------------

/** Where the story is told: on the map beside the city, or on the plain board of the lesson
 *  (Lesson.tsx), where there is no city to point at and no box to ask questions in. */
export type Medium = "map" | "board";

export function buildTour(index: Index, map: CityMap, medium: Medium = "map"): Stop[] {
  const board = medium === "board";
  const ov = overview(index, map);
  const repo = index.analysis.repo;
  const onMap = (id: string) => map.buildingOf.has(id) || map.cityById.has(id);
  const name = (id: string) => index.byId.get(id)?.name ?? id;
  const code = (id: string) => `\`${name(id)}\``;
  const fileOf = (id: string) => {
    const c = map.cityById.has(id) ? id : map.cityOf.get(id);
    return c ? (map.cityById.get(c)?.label ?? name(c)) : null;
  };
  const effectsOf = (id: string) => (index.analysis.effects ?? []).filter((e) => e.node === id);

  // nothing is said twice: every description passes through here
  const said = new Set<string>();
  const fresh = (s: string) => {
    const k = s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
    if (!k || said.has(k)) return "";
    said.add(k);
    return s;
  };
  /** What a place does, in one sentence: the AI's summary if there is one, else its docstring. */
  const what = (id: string) => {
    const lead = index.analysis.explanations?.[id]?.summary;
    return fresh(lead ? sentence(lead) : cleanDoc(index.byId.get(id)?.doc, name(id)));
  };

  const start = startOf(index, map);
  const kind =
    start?.how === "entry"
      ? start.kind === "http"
        ? "a web service: other programs and browsers send it requests"
        : start.kind === "main"
          ? "a program you run"
          : "a command-line tool: you run it by typing a command"
      : start?.how === "door"
        ? "a library: code that other programs bring in and call"
        : "a code project";
  const purpose = ov.purpose.map((p, i) => fresh(sentences(plainMarkup(p), i === 0 ? 200 : 260))).filter(Boolean);
  const core = ov.parts.filter((p) => p.functions > 0 && !isTesty(`${p.name}/`) && map.districts.some((d) => d.id === p.id));
  const aside = ov.parts.filter((p) => !core.includes(p)).map((p) => p.name);

  const stops: Stop[] = [];
  const path = start ? runPath(index, start.id, MAX_STEPS + 1, (id) => onMap(id)) : [];

  // 1. what it is and what the trip will cover
  stops.push({
    role: "intro",
    chapter: "What this is",
    title: repo,
    text: [
      `${repo} is ${kind}. ${purpose.join(" ")}`.trim(),
      `This tour tells its story in three parts: first how the code is laid out, then one piece of work followed from where it starts to where it finishes, and last a short recap. ` +
        (board ? "Take it at your own pace: Next moves on and Back goes back." : `Take it at your own pace. Next moves on, Back goes back, and you can ask a question at any stop.`),
    ].join("\n\n"),
    at: "home",
  });

  // 2. how it is laid out
  if (core.length) {
    const single = core.length === 1;
    const d = core[0];
    let text: string;
    if (single) {
      const biggest = map.cities
        .filter((c) => c.district === d.id && !c.external)
        .sort((a, b) => b.buildings.length - a.buildings.length)
        .slice(0, 3)
        .map((c) => {
          const doc = cleanDoc(index.byId.get(c.id)?.doc, c.label);
          return doc ? `\`${c.label}\` (${doc.replace(/[.!?]$/, "").replace(/^./, (x) => x.toLowerCase())})` : `\`${c.label}\``;
        });
      text = `Nearly all the code lives in one neighbourhood, ${d.name}: ${plural(d.modules, "file")} holding ${plural(d.functions, "function")}. ${board ? "Each file holds functions and classes: the small named pieces that do the work." : "Each file is a small city on the map, and each building in it is a function or class."} The biggest are ${list(biggest)}.`;
    } else {
      const shown = core.slice(0, 3);
      text = `The code is split into ${plural(core.length, "neighbourhood")}, each a group of files${board ? "" : " on the map"}. The main ones are ${list(shown.map((p) => `${p.name} (${plural(p.modules, "file")})`))}. ${board ? "Each file holds functions and classes: the small named pieces that do the work." : "Each file is a small city, and each building in it is a function or class."}`;
      for (const p of shown) {
        const doc = cleanDoc(p.doc, p.name);
        if (doc) text += ` In its own words, ${p.name} is there to “${doc.replace(/[.!?]$/, "").replace(/^./, (x) => x.toLowerCase())}”.`;
      }
    }
    if (aside.length) text += `\n\nAround the edges sit ${list(aside)}. They check the code, show it off or build it, and the tour leaves them out.`;
    stops.push({ role: "parts", chapter: "How it is laid out", title: single ? d.name : "The neighbourhoods", text, at: single ? { kind: "district", id: d.id } : "home" });
  }

  // 3. where it starts: the pin
  if (start) {
    const file = fileOf(start.id);
    const inFile = file && file !== name(start.id) ? `, in the ${file} file` : "";
    const why =
      start.how === "entry"
        ? `When someone runs ${repo}${start.detail ? ` (${start.detail})` : ""}, this is the first piece of its own code that runs. Everything else in the story is reached from here.`
        : start.how === "door"
          ? `It is a front door: one of the things other programs call when they use ${repo}, and more of the code is reached from it than from any other.`
          : `The code doesn't say where it starts running, so the story begins at the part the rest of the code relies on most.`;
    const paras = [`The story starts ${board ? "at" : "at the pin:"} ${code(start.id)}${inFile}. ${why}`];
    const w = what(start.id);
    if (w) paras.push(`What it does: ${w}`);
    if (path.length > 1) paras.push("Next, let's follow what it does with the work.");
    stops.push({
      role: "start",
      chapter: "Where it starts",
      title: name(start.id),
      text: paras.join("\n\n"),
      at: { kind: "node", id: start.id },
      guess: path.length > 1 ? guessFor(index, start.id, path[1], new Set(path.slice(0, 1)), onMap) : undefined,
    });
  }

  // 4. follow the work, one step at a time
  const steps = path.slice(1);
  const told = new Set<string>(); // effects already pointed out
  const LINK = [
    (a: string, b: string) => `${a} hands the work to ${b}`,
    (a: string, b: string) => `From ${a}, the work moves on to ${b}`,
    (a: string, b: string) => `${a} passes it along to ${b}`,
    (a: string, b: string) => `Then ${a} calls on ${b}`,
  ];
  steps.forEach((id, i) => {
    const prev = path[i];
    const moved = fileOf(id) && fileOf(id) !== fileOf(prev) ? `, over in the ${fileOf(id)} file` : "";
    const to = name(id) === name(prev) ? `a different ${code(id)}` : code(id);
    const paras = [`${LINK[i % LINK.length](code(prev), to)}${moved}. ${what(id)}`.trim()];
    const also = callees(index, prev)
      .filter((c) => c !== id && !path.includes(c) && onMap(c))
      .sort((a, b) => reach(index, b) - reach(index, a))
      .slice(0, 2);
    if (also.length && i === 0) paras[0] += ` Along the way ${code(prev)} also uses ${list(also.map(code))}, but this is where most of the work goes.`;
    const fx = effectsOf(id).find((e) => !told.has(e.category));
    if (fx) {
      told.add(fx.category);
      paras.push(`This is a place where the code touches the world outside the program: it ${effectWords(fx.category)}.`);
    }
    if (i === steps.length - 1) {
      paras.push(
        callees(index, id).some((c) => !path.includes(c))
          ? "The trail goes deeper from here, but this is far enough to see the pattern."
          : "This is the end of the line: it does its part without handing the work on.",
      );
    }
    const next = steps[i + 1];
    stops.push({
      role: "step",
      chapter: `Following the work · step ${i + 1} of ${steps.length}`,
      title: name(id),
      text: paras.join("\n\n"),
      at: { kind: "node", id },
      guess: next ? guessFor(index, id, next, new Set(path.slice(0, i + 2)), onMap) : undefined,
    });
  });

  // 5. where it touches the outside world, if the trail didn't show it
  const reached = new Set(start ? [start.id] : []);
  if (start) {
    const todo = [start.id];
    while (todo.length && reached.size < 5000) for (const c of callees(index, todo.pop()!)) if (!reached.has(c)) (reached.add(c), todo.push(c));
  }
  const outside: [string, string][] = [];
  const fx = [...(index.analysis.effects ?? [])].sort((a, b) => Number(reached.has(b.node)) - Number(reached.has(a.node)));
  for (const e of fx) {
    if (outside.length >= MAX_OUTSIDE) break;
    if (!onMap(e.node) || testy(index, e.node) || path.includes(e.node) || told.has(e.category) || outside.some(([id]) => id === e.node)) continue;
    told.add(e.category);
    outside.push([e.node, e.category]);
  }
  outside.forEach(([id, cat], i) => {
    const file = fileOf(id);
    const lead =
      i === 0
        ? `Most code only talks to other code, but a few places reach outside the program. ${code(id)}${file ? `, in the ${file} file,` : ""} ${effectWords(cat)}.`
        : `Another one: ${code(id)}${file ? `, in the ${file} file,` : ""} ${effectWords(cat)}.`;
    const tie = reached.has(id) && start ? ` It is reached from ${code(start.id)}, just further down a side road.` : "";
    stops.push({ role: "outside", chapter: "Where it touches the world", title: name(id), text: `${lead}${tie} ${what(id)}`.trim(), at: { kind: "node", id } });
  });

  // 6. the part everything leans on, if the trail didn't pass it
  const hub = ov.start.find((s) => s.why.startsWith("The hub"));
  const seenFiles = new Set([...path, ...outside.map(([id]) => id)].map((id) => (map.cityById.has(id) ? id : map.cityOf.get(id))));
  if (hub && onMap(hub.id) && !testy(index, hub.id) && !seenFiles.has(hub.id)) {
    const n = hub.why.match(/(\d+) times/)?.[1];
    stops.push({
      role: "hub",
      chapter: "What everything leans on",
      title: name(hub.id),
      text: `One more place worth knowing: ${code(hub.id)}. Other files call into it${n ? ` ${n} times` : ""}, more than any other, so you'll meet it again and again. ${what(hub.id)}`.trim(),
      at: { kind: "node", id: hub.id },
    });
  }

  // 7. the recap
  const trail = steps.slice(0, 4).map(code);
  const recap: string[] = [];
  recap.push(`That's the whole story. Put simply, ${repo} is ${kind.split(":")[0]}.${purpose[0] ? ` ${purpose[0]}` : ""}`);
  if (start) {
    let s = `The work starts at ${code(start.id)}`;
    if (trail.length) s += `, then passes through ${list(trail)}${steps.length > trail.length ? " and on from there" : ""}`;
    if (outside.length) s += `. It reaches the outside world in places like ${list(outside.map(([id]) => code(id)))}`;
    recap.push(`${s}.`);
  }
  recap.push(
    board
      ? "You don't need to hold all of it in your head. Go back to the map to see every part as a city, and click any building to read its code."
      : "You don't need to hold all of it in your head. Click any building to read its code and have it explained, come back to the pin whenever you want to start again, or ask a question below.",
  );
  stops.push({ role: "recap", chapter: "Recap", title: repo, text: recap.join("\n\n"), at: "home" });
  return stops;
}

/** A short memory of the tour so far, for the AI: what each stop has already told the reader. */
export function storySoFar(stops: Stop[], at: number): string {
  return stops
    .slice(0, at + 1)
    .map((s, i) => `${i + 1}. ${s.chapter} — ${s.title}: ${s.text.replace(/\s+/g, " ")}`)
    .join("\n");
}
