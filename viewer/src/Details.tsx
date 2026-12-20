import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { NamesContext, Rich } from "./Rich";
import { CATEGORY_NAME, categoryOf, findingsIn, matters } from "./findings";
import type { CityMap } from "./city";
import type { Selection } from "./CityScene";
import type { Index } from "./model";
import { ancestors, search } from "./model";
import { describeDistrict, describeNode, describeSystem, topicGroups, usersOf } from "./describe";
import { Breakdown, KeyBox } from "./Breakdown";
import { highlight } from "./highlight";
import { ask, isLive, NeedKey } from "./live";
import { themeFor, type ThemeName } from "./theme";
import { currentLook } from "./looks";
import { impactOf, rangesText } from "./impact";
import { TracePanel } from "./TracePanel";
import { createPortal } from "react-dom";
import { SaveControl } from "./Tray";
import { NeighbourMap } from "./MiniMap";
import { overview } from "./overview";
import { learningPath } from "./path";
import { explanationFor, KIND_PLAIN, keepExplanation, LevelContext, simpler, useLevel, type Level } from "./level";
import type { TrayItem } from "./tray";
import type { Evidence, Explanation, Finding, GEdge, GNode } from "./types";

interface Props {
  index: Index;
  map: CityMap;
  selection: Selection;
  theme: ThemeName;
  onSelect: (s: Selection, fly?: boolean) => void;
  showImpact?: boolean;
  showTrace?: boolean;
  traceStep?: number | null;
  onTraceStep?: (i: number | null) => void;
  tray?: TrayItem[];
  onTrayAdd?: (t: TrayItem) => void;
  onTour?: () => void;
  onLesson?: () => void;
}

/** With nothing selected: what the repo is for, its main parts and where to start reading. */
function RepoOverview({ index, map, onGo, onDistrict, onTour, onLesson }: { index: Index; map: CityMap; onGo: (id: string) => void; onDistrict: (id: string) => void; onTour?: () => void; onLesson?: () => void }) {
  const ov = useMemo(() => overview(index, map), [index, map]);
  const level = useLevel();
  const path = useMemo(() => learningPath(index, map, level), [index, map, level]);
  const name = (id: string) => index.byId.get(id)?.name ?? id;
  return (
    <section className="overview">
      {onTour && (
        <button className="explain-btn tour-start" onClick={onTour} title="A walk through the repo: what it is, its main parts, then how it runs (arrow keys step, Esc ends)">
          <span className="engraved">Take the tour</span>
        </button>
      )}
      {onLesson && (
        <button className="link small tour-lesson" onClick={onLesson} title="The same story on a plain dark board, drawn one step at a time, with the map put away">
          or as a lesson, full screen
        </button>
      )}
      {ov.purpose.length > 0 && (
        <>
          <div className="facts-label">What it is</div>
          {ov.purpose.map((p, i) => <p key={i} className={i === 0 ? "lead" : undefined}>{p}</p>)}
        </>
      )}
      {ov.parts.length > 0 && (
        <>
          <div className="facts-label">Main parts</div>
          <ul>
            {ov.parts.slice(0, 8).map((p) => (
              <li key={p.id}>
                <button className="link" onClick={() => onDistrict(p.id)}>{p.name}</button>
                <span className="muted small"> {plural(p.modules, "module")} · {plural(p.functions, "function")}</span>
                {p.doc && <div className="small">{p.doc}</div>}
              </li>
            ))}
          </ul>
        </>
      )}
      {path.length > 0 && (
        <>
          <div className="facts-label">Read these in order</div>
          <ol className="learn-path">
            {path.map((s) => (
              <li key={s.id}>
                <button className="link" onClick={() => onGo(s.id)}>{name(s.id)}</button>
                <div className="small muted">{s.why}</div>
              </li>
            ))}
          </ol>
        </>
      )}
    </section>
  );
}

const KIND_WORD: Record<string, string> = { main: "script", cli: "command", http: "web route" };

/** What a change touches, listed nearest first: the places it edits, then their callers. */
function ImpactPanel({ index, onGo }: { index: Index; onGo: (id: string) => void }) {
  const imp = index.analysis.impact;
  if (!imp) return null;
  const name = (id: string) => index.byId.get(id)?.name ?? id;
  const byDistance = new Map<number, string[]>();
  for (const a of imp.affected) byDistance.set(a.distance, [...(byDistance.get(a.distance) ?? []), a.node]);
  const unread = imp.files.filter((f) => !f.analysed && f.status !== "deleted");
  const removed = imp.files.filter((f) => f.status === "deleted");
  const s = imp.source;
  const title = s.pr ? (
    <>
      {s.url ? <a href={s.url} target="_blank" rel="noreferrer">{s.pr}</a> : s.pr}
      {s.title ? ` · ${s.title}` : ""}
    </>
  ) : s.git ? <span className="mono">{s.git}</span> : <span className="mono">{s.diff ?? "a diff"}</span>;
  const where = (id: string) => {
    const n = index.byId.get(id);
    const parent = n?.parent ? index.byId.get(n.parent) : undefined;
    return parent && parent.kind !== "repo" ? parent.name : "";
  };
  const row = (id: string, extra?: ReactNode) => (
    <li key={id}>
      <button className="link" onClick={() => onGo(id)}>{name(id)}</button>
      {where(id) && <span className="muted small"> in {where(id)}</span>}
      {extra}
    </li>
  );
  // a new file is one line, not one per function in it
  const newFiles = new Map<string, number>();
  const edited = imp.changed.filter((c) => {
    if (c.status !== "added") return true;
    newFiles.set(c.path, (newFiles.get(c.path) ?? 0) + 1);
    return false;
  });
  const moduleOf = (path: string) => imp.changed.find((c) => c.path === path && index.byId.get(c.node)?.kind === "module")?.node;
  const ways = (d: number) => (d === 1 ? "Call it directly" : `${d} calls away`);
  return (
    <section className="impact">
      <div className="facts-label">Change</div>
      <p>{title}</p>
      <p className="muted">
        {plural(imp.files.length, "file")} in the diff · {plural(imp.changed.length, "place")} changed ·{" "}
        {plural(imp.affected.length, "place")} that depend on them
      </p>
      {imp.entry_points.length > 0 && (
        <p>
          Reaches{" "}
          {imp.entry_points.map((e, i) => (
            <span key={e.node}>
              {i > 0 && ", "}
              <button className="link" onClick={() => onGo(e.node)}>{name(e.node)}</button> ({KIND_WORD[e.kind] ?? e.kind})
            </span>
          ))}
          , so people using the program can notice it.
        </p>
      )}
      {(imp.findings ?? []).length > 0 && (
        <details className="group" open>
          <summary>Flagged on changed lines <span className="tcount">{imp.findings!.length}</span></summary>
          <ul>
            {imp.findings!.map((i) => {
              const f = index.analysis.findings[i];
              if (!f) return null;
              return (
                <li key={i}>
                  <span className={`sev ${f.kind} ${f.severity}`}>{f.severity}</span> {f.message}
                  {f.node && (
                    <>
                      {" "}
                      <button className="link" onClick={() => onGo(f.node!)}>{name(f.node)}</button>
                    </>
                  )}
                </li>
              );
            })}
          </ul>
        </details>
      )}
      <details className="group" open>
        <summary>Changed <span className="tcount">{imp.changed.length}</span></summary>
        <ul>
          {[...newFiles].map(([path, n]) => {
            const mod = moduleOf(path);
            return (
              <li key={path}>
                {mod ? <button className="link" onClick={() => onGo(mod)}>{path}</button> : <span className="mono small">{path}</span>}
                <span className="muted small"> new file, {plural(n, "place")}</span>
              </li>
            );
          })}
          {edited.map((c) => row(c.node, <span className="muted small"> · {rangesText(c.lines)}</span>))}
        </ul>
      </details>
      {[...byDistance].sort((a, b) => a[0] - b[0]).map(([d, ids]) => (
        <details className="group" key={d} open={d === 1}>
          <summary>{ways(d)} <span className="tcount">{ids.length}</span></summary>
          <ul>{ids.map((id) => row(id))}</ul>
        </details>
      ))}
      {(unread.length > 0 || removed.length > 0) && (
        <details className="group">
          <summary>Not on the map <span className="tcount">{unread.length + removed.length}</span></summary>
          <ul>
            {unread.map((f) => <li key={f.path} className="mono small">{f.path} <span className="muted">({f.status}, not code the map reads)</span></li>)}
            {removed.map((f) => <li key={f.path} className="mono small">{f.path} <span className="muted">(deleted)</span></li>)}
          </ul>
        </details>
      )}
    </section>
  );
}

/** One line on a selected place: changed by the diff, or depending on something that was. */
function ImpactNote({ index, id, onGo }: { index: Index; id: string; onGo: (id: string) => void }) {
  const info = impactOf(index.analysis.impact, id);
  if (!info) return null;
  const name = (x: string) => index.byId.get(x)?.name ?? x;
  if (info.kind === "changed")
    return <p className="impact-note">Changed in this diff{info.status === "added" ? " (new)" : info.lines.length ? `, ${rangesText(info.lines)}` : ""}.</p>;
  return (
    <p className="impact-note">
      Depends on the change:{" "}
      {info.path.map((x, i) => (
        <span key={x}>
          {i > 0 && " → "}
          {i === 0 ? name(x) : <button className="link" onClick={() => onGo(x)}>{name(x)}</button>}
        </span>
      ))}
    </p>
  );
}

function Where({ ev }: { ev: Evidence }) {
  return (
    <div className="ev">
      <span className="loc">
        {ev.path}:{ev.line}
      </span>
      <code>{ev.snippet}</code>
    </div>
  );
}

const EFFECT_LABEL: Record<string, string> = {
  network: "Network",
  fs: "Files",
  process: "Programs",
  env: "Settings",
  code: "Runs code",
  input: "Input",
};

/** What the analyzer flagged here: malicious in red, likely bugs in orange, logic errors in
 *  yellow, worst first. */
function Findings({ index, id, onGo }: { index: Index; id: string; onGo: (id: string) => void }) {
  const found = findingsIn(index, id);
  const list = found.filter((f) => matters(index, f));
  const notes = found.filter((f) => !matters(index, f));
  const [all, setAll] = useState(false);
  const [showNotes, setShowNotes] = useState(false);
  useEffect(() => {
    setAll(false);
    setShowNotes(false);
  }, [id]);
  if (!found.length) return null;
  const counts = { malicious: 0, bug: 0, logic: 0 };
  for (const f of list) counts[categoryOf(f)]++;
  const tally = (["malicious", "bug", "logic"] as const).filter((k) => counts[k]).map((k) => `${counts[k]} ${CATEGORY_NAME[k]}`).join(" · ");
  const shown = all ? list : list.slice(0, 6);
  const item = (f: Finding, i: number, note: boolean) => (
    <li key={i} className={`finding ${note ? "note" : categoryOf(f)} sev-${f.severity}`}>
      <span className="f-icon" aria-hidden>{note ? "i" : f.kind === "security" ? "!" : categoryOf(f) === "logic" ? "?" : "✱"}</span>
      <div className="f-body">
        <div className="f-msg">
          {f.message} <span className={`sev ${f.severity}`}>{f.severity}</span>
        </div>
        {f.node && f.node !== id && (
          <button className="link small" onClick={() => onGo(f.node!)}>{index.byId.get(f.node)?.name ?? f.node}</button>
        )}
        {f.evidence[0] && <Where ev={f.evidence[0]} />}
      </div>
    </li>
  );
  return (
    <section className="findings">
      <h3>
        Findings <span className="count">{tally || "none that matter"}</span>
      </h3>
      {list.length > 0 && <ul>{shown.map((f, i) => item(f, i, false))}</ul>}
      {list.length > shown.length && (
        <button className="link small" onClick={() => setAll(true)}>show all {list.length}</button>
      )}
      {notes.length > 0 && (
        <>
          <button
            className="link small notes-toggle"
            aria-expanded={showNotes}
            title="Low-severity hits, and hits in tests, docs or examples: not counted as findings"
            onClick={() => setShowNotes(!showNotes)}
          >
            {showNotes ? "Hide" : "Show"} {notes.length} low {notes.length === 1 ? "note" : "notes"}
          </button>
          {showNotes && <ul className="notes">{notes.map((f, i) => item(f, i, true))}</ul>}
        </>
      )}
    </section>
  );
}

/** What this code does to the world outside it, read from the code: network, files, programs. */
function Effects({ index, id }: { index: Index; id: string }) {
  const list = (index.analysis.effects ?? []).filter((e) => e.node === id);
  if (!list.length) return null;
  const groups = new Map<string, typeof list>();
  for (const e of list) groups.set(e.category, [...(groups.get(e.category) ?? []), e]);
  return (
    <section className="effects">
      <h3>
        What it touches <span className="count">{list.length}</span>
      </h3>
      <ul>
        {[...groups].map(([cat, es]) => (
          <li key={cat}>
            <span className={`fx-tag fx-${cat}`}>{EFFECT_LABEL[cat] ?? cat}</span>
            <span className="fx-list">
              {[...new Set(es.map((e) => e.detail))].slice(0, 4).map((d) => (
                <span key={d} className="fx-item" title={es.find((e) => e.detail === d)?.evidence.snippet}>{d}</span>
              ))}
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

// ---------------------------------------------------------------------------------------------
// the system, top to bottom: districts, cities (modules), classes, functions

function Swatch({ color, shape = "square" }: { color: string; shape?: "square" | "dot" | "ring" }) {
  return <span className={`sw ${shape}`} style={{ ["--c" as string]: color }} />;
}

const KIND_COLOR: Record<string, string> = { class: "#b08d4a", function: "#5a7f99", external: "#8a7356" };

export function SystemTree({ index, map, selection, onSelect }: Omit<Props, "theme">) {
  const [open, setOpen] = useState<Set<string>>(new Set());
  const selectedId = selection?.kind === "node" || selection?.kind === "district" ? selection.id : null;
  const rowRef = useRef<HTMLButtonElement | null>(null);

  // open the branch that leads to the selection
  useEffect(() => {
    if (!selection) return;
    const next = new Set(open);
    if (selection.kind === "district") next.add(`d:${selection.id}`);
    if (selection.kind === "node") {
      const city = map.cityById.get(map.cityOf.get(selection.id) ?? selection.id);
      if (city) next.add(`d:${city.district}`);
      for (const a of ancestors(index, selection.id)) next.add(a);
      // and the topic group it sits in, when its parent's functions are split into topics
      const parent = index.byId.get(selection.id)?.parent;
      if (parent) {
        const fns = (index.children.get(parent) ?? []).map((k) => index.byId.get(k)!).filter((n) => n.kind === "function");
        const g = topicGroups(fns.map((f) => ({ id: f.id, name: f.name }))).find(([, ids]) => ids.includes(selection.id));
        if (g?.[0]) next.add(`${parent}|g:${g[0]}`);
      }
    }
    setOpen(next);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selection, map]);
  useEffect(() => {
    rowRef.current?.scrollIntoView({ block: "nearest" });
  }, [selectedId, open]);

  const toggle = (k: string) => {
    const next = new Set(open);
    if (next.has(k)) next.delete(k);
    else next.add(k);
    setOpen(next);
  };
  const row = (key: string, depth: number, kids: boolean, body: React.ReactNode, sel: Selection, isSel: boolean) => (
    <li key={key}>
      <div className={`trow${isSel ? " on" : ""}`} style={{ paddingLeft: depth * 14 }}>
        <button className="twist" disabled={!kids} onClick={() => toggle(key)} aria-label="expand">
          {kids ? (open.has(key) ? "▾" : "▸") : ""}
        </button>
        <button className="tname" ref={isSel ? rowRef : undefined} onClick={() => onSelect(sel, true)}>
          {body}
        </button>
      </div>
    </li>
  );

  const memberRow = (k: string, depth: number): React.ReactNode[] => {
    const n = index.byId.get(k)!;
    const sub = (index.children.get(k) ?? []).some((c) => index.byId.get(c)?.kind === "function");
    const out: React.ReactNode[] = [
      row(k, depth, sub && n.kind === "class", <><Swatch color={KIND_COLOR[n.kind]} shape="dot" /> {n.name}{n.kind === "class" && <span className="tcount">class · {(index.children.get(k) ?? []).length}</span>}</>, { kind: "node", id: k }, selectedId === k),
    ];
    if (n.kind === "class" && open.has(k)) out.push(...nodeRows(k, depth + 1));
    return out;
  };
  // classes first, then functions; a long list of functions is split into topics
  const nodeRows = (id: string, depth: number): React.ReactNode[] => {
    const kids = (index.children.get(id) ?? []).map((k) => index.byId.get(k)!);
    const classes = kids.filter((n) => n.kind === "class").map((n) => n.id);
    const fns = kids.filter((n) => n.kind === "function");
    const out = classes.flatMap((k) => memberRow(k, depth));
    for (const [g, ids] of topicGroups(fns.map((f) => ({ id: f.id, name: f.name })))) {
      if (!g) {
        out.push(...ids.flatMap((k) => memberRow(k, depth)));
        continue;
      }
      const key = `${id}|g:${g}`;
      out.push(
        <li key={key}>
          <div className="trow" style={{ paddingLeft: depth * 14 }}>
            <button className="twist" onClick={() => toggle(key)}>{open.has(key) ? "▾" : "▸"}</button>
            <button className="tname topic" onClick={() => toggle(key)}>
              {g} <span className="tcount">{ids.length}</span>
            </button>
          </div>
        </li>,
      );
      if (open.has(key)) out.push(...ids.flatMap((k) => memberRow(k, depth + 1)));
    }
    return out;
  };

  const districts = [...map.districts];
  const ext = map.cities.filter((c) => c.external);
  return (
    <ul className="tree">
      {row("repo", 0, false, <><strong>{index.analysis.repo}</strong> <span className="tcount">whole system</span></>, null, selection === null)}
      {districts.map((d) => {
        const cities = map.cities.filter((c) => c.district === d.id);
        const fns = cities.reduce((s, c) => s + c.buildings.length, 0);
        return [
          row(`d:${d.id}`, 1, true, <><Swatch color={d.color} shape="ring" /> {d.name} <span className="tcount">{plural(cities.length, "module")} · {fns} fn</span></>, { kind: "district", id: d.id }, selectedId === d.id && selection?.kind === "district"),
          ...(open.has(`d:${d.id}`)
            ? cities.flatMap((c) => [
                row(c.id, 2, c.buildings.length > 0, <><Swatch color={c.color} /> {c.label} <span className="tcount">{c.buildings.length}</span></>, { kind: "node", id: c.id }, selectedId === c.id),
                ...(open.has(c.id) ? nodeRows(c.id, 3) : []),
              ])
            : []),
        ];
      })}
      {ext.length > 0 && row("d:outside", 1, false, <><Swatch color="#94a3b8" shape="ring" /> outside libraries <span className="tcount">{ext.length}</span></>, null, false)}
    </ul>
  );
}

/** Small drawings of the building shapes, so the key matches what's on the map. */
function ShapeIcon({ kind }: { kind: "slab" | "round" | "test" | "spire" | "pavilion" | "warehouse" }) {
  const glass = "#8ea8b2";
  const edge = "#4a5a5e";
  const art = {
    slab: <rect x="6" y="2" width="8" height="16" rx="1" fill={glass} stroke={edge} />,
    round: <><rect x="6" y="3" width="8" height="15" fill={glass} stroke={edge} /><ellipse cx="10" cy="3" rx="4" ry="1.6" fill={glass} stroke={edge} /></>,
    test: <><rect x="3" y="11" width="14" height="7" fill={glass} stroke={edge} /><rect x="6" y="7" width="8" height="4" fill={glass} stroke={edge} /></>,
    spire: <path d="M10 1 L14 18 H6 Z" fill={glass} stroke={edge} strokeLinejoin="round" />,
    pavilion: <><path d="M4 11 L10 7 L16 11 Z" fill="#6c8846" stroke={edge} strokeLinejoin="round" /><rect x="6" y="11" width="8" height="7" fill={glass} stroke={edge} /></>,
    warehouse: <><path d="M3 10 L10 6 L17 10 V18 H3 Z" fill="#8f7a5c" stroke={edge} strokeLinejoin="round" /></>,
  }[kind];
  return <svg className="shape-icon" viewBox="0 0 20 20" aria-hidden>{art}</svg>;
}

export function Legend({ theme }: { theme: ThemeName }) {
  const T = themeFor(theme, currentLook());
  return (
    <div className="legend">
      <h4>The map, from largest to smallest</h4>
      <ol>
        <li><span className="sw ring" style={{ ["--c" as string]: "#404c24" }} /><span><b>District</b>: a top-level package, drawn as an outlined plate.</span></li>
        <li><span className="sw square" style={{ ["--c" as string]: "#4f7390" }} /><span><b>City</b>: one module (one file). Its colour marks its plot, its sign and the roads that leave it.</span></li>
        <li><span className="sw square" style={{ ["--c" as string]: "#b08d4a" }} /><span><b>Walled block</b>: a class. Its methods stand inside the walls.</span></li>
        <li><span className="sw dot" style={{ ["--c" as string]: "#5a7f99" }} /><span><b>Building</b>: one function or method. The more calls it takes part in, the taller it is.</span></li>
        <li><span className="sw dot" style={{ ["--c" as string]: "#5a7f99", opacity: 0.45 }} /><span><b>Faint building</b>: one you have already opened, so the parts you have not read yet stand out.</span></li>
      </ol>
      <h4>Building shapes</h4>
      <ol className="shapes">
        <li><ShapeIcon kind="slab" /><span><b>Square glass tower</b>: a function</span></li>
        <li><ShapeIcon kind="round" /><span><b>Round tower</b>: a method of a class</span></li>
        <li><ShapeIcon kind="test" /><span><b>Low two-step block</b>: a test</span></li>
        <li><ShapeIcon kind="spire" /><span><b>Spire</b>: a special method such as <code>__init__</code>, which Python calls for you</span></li>
        <li><ShapeIcon kind="pavilion" /><span><b>Small pavilion</b>: a private helper (its name starts with <code>_</code>)</span></li>
        <li><ShapeIcon kind="warehouse" /><span><b>Brown warehouse</b>: code from an outside library</span></li>
      </ol>
      <h4>Roads, when something is selected</h4>
      <ol>
        <li><span className="sw square" style={{ ["--c" as string]: T.self }} /><span><b>Amber outline</b>: what you selected.</span></li>
        <li><span className="flowkey" style={{ ["--c" as string]: T.out }} /><span><b>Slate blue</b>: calls it makes. The dashes move toward the code being called.</span></li>
        <li><span className="flowkey" style={{ ["--c" as string]: T.in }} /><span><b>Chestnut</b>: calls made to it.</span></li>
        <li><span className="flowkey solid" style={{ ["--c" as string]: "#8a7a62" }} /><span><b>Solid or faded</b>: a solid road carries many calls. A faded one carries only calls the analyzer could not prove, marked <i>likely</i>.</span></li>
      </ol>
    </div>
  );
}

/** What a building's shape says, decided the same way the map draws it. */
function shapeOf(name: string, kind: string, external: boolean): string {
  if (external) return "a brown warehouse: code from an outside library";
  if (/^test/i.test(name)) return "a low two-step block: a test";
  if (/^__.*__$/.test(name)) return "a tapered spire: a special __method__ Python calls for you";
  if (name.startsWith("_")) return "a small pavilion: a private _helper";
  if (kind === "method") return "a round tower: a method of a class";
  return "a square glass tower: a function";
}

/** The colour key, kept at the foot of the right panel. Hover the icon to see what the
 *  selected place's colour and shape mean, with the full key below it. */
function KeyBar({ index, map, selection, theme }: { index: Index; map: CityMap; selection: Selection; theme: ThemeName }) {
  let swatch: string | null = null;
  let meaning: ReactNode = "Nothing is selected. Click a place on the map to see what its colour and shape mean.";
  if (selection?.kind === "district") {
    const d = map.districts.find((x) => x.id === selection.id);
    if (d) {
      swatch = d.color;
      meaning = <>A district: the package <b>{d.name}</b>. Its outlined plate carries this colour, and every module in it sits on the plate.</>;
    }
  } else if (selection?.kind === "road") {
    const r = map.roads.find((x) => x.id === selection.id);
    if (r) {
      swatch = r.color;
      meaning = <>A road: {r.edges.length} {r.kind === "imports" ? "imports" : "calls"} from <b>{map.cityById.get(r.source)?.label}</b> to <b>{map.cityById.get(r.target)?.label}</b>. It carries the colour of the module it leaves. A more solid road is used more often{r.likely ? "; this one is faded because the analyzer could only say these calls are likely" : ""}.</>;
    }
  } else if (selection?.kind === "node") {
    const node = index.byId.get(selection.id);
    const city = map.cityById.get(selection.id) ?? map.cityById.get(map.cityOf.get(selection.id) ?? "");
    const b = map.buildingById.get(map.buildingOf.get(selection.id) ?? selection.id);
    if (node && city && map.cityById.has(selection.id)) {
      swatch = city.color;
      meaning = <>A city: the module <b>{city.label}</b>. This colour marks its plot, its sign and the roads that leave it.</>;
    } else if (node && city) {
      swatch = city.color;
      const what = node.kind === "class"
        ? "a walled block: a class, with a building for each method"
        : shapeOf(node.name, b?.kind ?? node.kind, city.external);
      meaning = (
        <>
          <b>{node.name}</b> is {what}. It lives in the module <b>{city.label}</b> and carries its colour.
        </>
      );
    }
  }
  return (
    <div className="keybar" tabIndex={0} aria-label="Colour key">
      <svg className="key-icon" viewBox="0 0 20 20" aria-hidden>
        <circle cx="6" cy="6" r="3.2" fill="#5f7f34" />
        <circle cx="14" cy="6" r="3.2" fill="#c98b2b" />
        <circle cx="6" cy="14" r="3.2" fill="#4f7390" />
        <circle cx="14" cy="14" r="3.2" fill="#8a4b2a" />
      </svg>
      <span className="key-title">Colour key</span>
      {swatch && <span className="key-swatch" style={{ background: swatch }} />}
      <div className="key-pop" role="tooltip">
        <div className="key-meaning">
          {swatch && <span className="key-swatch big" style={{ background: swatch }} />}
          <span>{meaning}</span>
        </div>
        <Legend theme={theme} />
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------------------------
// detail for the selection

/** Calls between groups, counted: "requests.sessions → 41". */
function Tally({ title, rows, color, onPick }: {
  title: string;
  rows: { id: string; label: string; color: string; n: number }[];
  color: string;
  onPick: (id: string) => void;
}) {
  if (rows.length === 0) return null;
  const max = Math.max(...rows.map((r) => r.n));
  return (
    <section>
      <h3>
        {title} <span className="count">{rows.reduce((s, r) => s + r.n, 0)}</span>
      </h3>
      <ul className="tally">
        {rows.map((r) => (
          <li key={r.id}>
            <button className="tname" onClick={() => onPick(r.id)}>
              <Swatch color={r.color} /> {r.label}
            </button>
            <span className="bar" style={{ width: `${(r.n / max) * 90}px`, background: color }} />
            <span className="tcount">{r.n}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}

function Code({ index, node }: { index: Index; node: GNode }) {
  const level = useLevel();
  const text = node.path ? index.analysis.sources?.[node.path] : undefined;
  if (!text || !node.line_start) {
    return node.kind === "function" || node.kind === "class" ? (
      <p className="muted small">No source in this analysis. Re-run <code>understanding analyze</code> to include it.</p>
    ) : null;
  }
  const all = text.split("\n");
  const end = node.line_end ?? node.line_start;
  const LIMIT = 400;
  const lines = all.slice(node.line_start - 1, Math.min(end, node.line_start - 1 + LIMIT));
  return (
    <details className="codebox" open={level === "expert" || (level === "familiar" && node.kind === "function")}>
      <summary>
        Code <span className="tcount">{node.path}:{node.line_start}-{end}</span>
      </summary>
      <pre className="code">
        {highlight(lines, node.language).map((toks, i) => (
          <div key={i}>
            <span className="ln">{node.line_start! + i}</span>
            {toks.map((t, j) => (t.k ? <span key={j} className={`tk-${t.k}`}>{t.t}</span> : t.t))}
          </div>
        ))}
      </pre>
      {end - node.line_start + 1 > LIMIT && <p className="muted small">First {LIMIT} lines shown.</p>}
    </details>
  );
}

/** A long list made walkable: a filter box, then groups (collapsed when there are many). */
function Grouped({ title, groups, render, total, filterText, fold = false }: {
  title: string;
  /** Start folded shut, with the title as the handle (Calls). */
  fold?: boolean;
  groups: [string, string[]][];
  render: (id: string) => React.ReactNode;
  total: number;
  filterText: (id: string) => string;
}) {
  const [q, setQ] = useState("");
  if (total === 0) return null;
  const needle = q.trim().toLowerCase();
  const shown = groups
    .map(([g, ids]) => [g, needle ? ids.filter((id) => filterText(id).toLowerCase().includes(needle)) : ids] as [string, string[]])
    .filter(([, ids]) => ids.length > 0);
  const many = total > 12;
  const head = (
    <h3>
      {title} <span className="count">{total}</span>
    </h3>
  );
  const Box = fold ? "details" : "section";
  return (
    <Box className={fold ? "fold" : undefined}>
      {fold ? <summary>{head}</summary> : head}
      {many && <input className="filter" placeholder={`Filter ${title.toLowerCase()}`} value={q} onChange={(e) => setQ(e.target.value)} />}
      {shown.map(([g, ids]) =>
        g ? (
          <details key={g} className="group" open={!many || !!needle}>
            <summary>
              {g} <span className="tcount">{ids.length}</span>
            </summary>
            <ul>{ids.map((id) => <li key={id}>{render(id)}</li>)}</ul>
          </details>
        ) : (
          <ul key="all">{ids.map((id) => <li key={id}>{render(id)}</li>)}</ul>
        ),
      )}
    </Box>
  );
}

function Members({ index, id, onGo }: { index: Index; id: string; onGo: (id: string) => void }) {
  const kids = (index.children.get(id) ?? []).map((k) => index.byId.get(k)!).filter((n) => n.kind === "class" || n.kind === "function");
  const classes = kids.filter((n) => n.kind === "class");
  const fns = kids.filter((n) => n.kind === "function");
  const groups: [string, string[]][] = [];
  if (classes.length) groups.push(["classes", classes.map((c) => c.id)]);
  for (const [g, ids] of topicGroups(fns.map((f) => ({ id: f.id, name: f.name })))) {
    groups.push([g || (classes.length ? "functions" : ""), ids]);
  }
  return (
    <Grouped
      title="Contains"
      groups={groups}
      total={kids.length}
      filterText={(k) => `${index.byId.get(k)?.name} ${index.byId.get(k)?.doc ?? ""}`}
      render={(k) => {
        const n = index.byId.get(k)!;
        return (
          <>
            <Swatch color={KIND_COLOR[n.kind]} shape="dot" />{" "}
            <button className="link" onClick={() => onGo(k)}>{n.name}</button>
            {n.kind === "class" && <span className="tcount">{(index.children.get(k) ?? []).length} members</span>}
            {n.doc && <div className="doc">{n.doc}</div>}
          </>
        );
      }}
    />
  );
}

/** Calls out of a node, grouped by the module or library they go to. */
function CallsOut({ index, map, edges, onGo }: { index: Index; map: CityMap; edges: GEdge[]; onGo: (id: string) => void }) {
  const where = (t: string) => {
    const n = index.byId.get(t);
    if (n?.kind === "external") return `library ${t.replace(/^ext:/, "").split(".")[0]}`;
    return map.cityOf.get(t) ?? index.byId.get(t)?.parent ?? "?";
  };
  const byGroup = new Map<string, string[]>();
  edges.forEach((e, i) => byGroup.set(where(e.target), [...(byGroup.get(where(e.target)) ?? []), String(i)]));
  const groups = [...byGroup].sort((a, b) => b[1].length - a[1].length);
  return (
    <Grouped
      fold
      title="Calls"
      groups={groups.length > 1 || edges.length > 12 ? groups : [["", groups[0]?.[1] ?? []]]}
      total={edges.length}
      filterText={(i) => edges[Number(i)].target}
      render={(i) => {
        const e = edges[Number(i)];
        return (
          <>
            <button className="link" onClick={() => onGo(e.target)}>{index.byId.get(e.target)?.name ?? e.target}</button>
            <span className={`badge ${e.confidence}`}>{e.confidence}</span>
            <Where ev={e.evidence} />
          </>
        );
      }}
    />
  );
}

/** Search the whole tree; each hit shows where it lives, top to bottom. */
export function TreeSearch({ index, map, onSelect }: { index: Index; map: CityMap; onSelect: Props["onSelect"] }) {
  const [q, setQ] = useState("");
  const hits = useMemo(() => (q.trim() ? search(index, q, 40) : []), [index, q]);
  const pathOf = (id: string) => {
    const city = map.cityById.get(map.cityOf.get(id) ?? "");
    const parts = [city?.district, city?.label];
    const parent = index.byId.get(index.byId.get(id)?.parent ?? "");
    if (parent?.kind === "class") parts.push(parent.name);
    return parts.filter(Boolean).join(" › ");
  };
  return (
    <div className="treesearch">
      <input placeholder="Search the system" value={q} onChange={(e) => setQ(e.target.value)} />
      {hits.length > 0 && (
        <ul className="hits">
          {hits.map((n) => (
            <li key={n.id}>
              <button className="tname" onClick={() => (onSelect({ kind: "node", id: n.id }, true), setQ(""))}>
                <Swatch color={KIND_COLOR[n.kind] ?? map.cityById.get(n.id)?.color ?? "#94a3b8"} shape={n.kind === "class" || n.kind === "function" ? "dot" : "square"} /> {n.name}
                <span className="tcount">{pathOf(n.id)}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** Everything that uses a function or class, grouped by the city its road comes from and the
 *  class block it starts in, with a filter and an option to follow callers of callers. */
function UsedBy({ index, map, node, onGo }: { index: Index; map: CityMap; node: GNode; onGo: (id: string) => void }) {
  const [all, setAll] = useState(false);
  const [q, setQ] = useState("");
  const users = useMemo(() => usersOf(index, node.id, all), [index, node.id, all]);
  const direct = useMemo(() => {
    // the call site of each direct caller, for "what it does with it"
    const m = new Map<string, GEdge>();
    for (const e of index.analysis.edges) {
      if (e.kind === "calls" && (e.target === node.id || e.target.startsWith(`${node.id}.`)) && !m.has(e.source)) m.set(e.source, e);
    }
    return m;
  }, [index, node.id]);
  const needle = q.trim().toLowerCase();
  const groups = new Map<string, Map<string, string[]>>(); // city -> block -> callers
  for (const id of users.keys()) {
    const n = index.byId.get(id);
    if (!n) continue;
    if (needle && !`${id} ${n.doc ?? ""}`.toLowerCase().includes(needle)) continue;
    const city = map.cityOf.get(id) ?? "?";
    const parent = n.parent ? index.byId.get(n.parent) : undefined;
    const block = parent?.kind === "class" ? parent.name : "";
    const g = groups.get(city) ?? new Map<string, string[]>();
    g.set(block, [...(g.get(block) ?? []), id]);
    groups.set(city, g);
  }
  const order = [...groups].sort((a, b) => count(b[1]) - count(a[1]));
  function count(g: Map<string, string[]>) {
    return [...g.values()].reduce((s, l) => s + l.length, 0);
  }
  if (users.size === 0 && !all) return null;
  return (
    <details className="fold">
      <summary>
        <h3>
          Used by <span className="count">{users.size}</span>
        </h3>
      </summary>
      <div className="usedby-tools">
        <input placeholder="Filter callers" value={q} onChange={(e) => setQ(e.target.value)} />
        <label>
          <input type="checkbox" checked={all} onChange={(e) => setAll(e.target.checked)} /> callers of callers too
        </label>
      </div>
      {order.map(([cityId, blocks]) => {
        const c = map.cityById.get(cityId);
        return (
          <details key={cityId} className="group" open={order.length <= 4}>
            <summary>
              <Swatch color={c?.color ?? "#94a3b8"} /> {c?.id ?? cityId} <span className="tcount">{count(blocks)}</span>
            </summary>
            {[...blocks].map(([block, ids]) => (
              <div key={block} className="block">
                {block && <div className="blockname">class {block}</div>}
                <ul>
                  {ids.sort((a, b) => users.get(a)! - users.get(b)!).map((id) => {
                    const n = index.byId.get(id)!;
                    const e = direct.get(id);
                    return (
                      <li key={id}>
                        <button className="link" onClick={() => onGo(id)}>{n.name}</button>
                        {all && <span className="hop">{users.get(id) === 1 ? "direct" : `${users.get(id)} steps`}</span>}
                        {n.doc && <div className="doc">{n.doc}</div>}
                        {e && <Where ev={e.evidence} />}
                      </li>
                    );
                  })}
                </ul>
              </div>
            ))}
          </details>
        );
      })}
    </details>
  );
}

// The order people use to learn unfamiliar code: what it is for, where it fits, what goes in,
// what it does step by step, what comes out and what else it touches, then what to watch for.
const SECTIONS: Record<string, [string, string][]> = {
  function: [
    ["purpose", "Why"],
    ["where_it_fits", "Where it fits"],
    ["inputs", "In"],
    ["steps", "Steps"],
    ["outputs", "Out"],
    ["side_effects", "Side effects"],
    ["watch_for", "Watch for"],
  ],
  class: [
    ["purpose", "Why"],
    ["where_it_fits", "Where it fits"],
    ["responsibilities", "Its jobs"],
    ["how_to_use", "How it's used"],
    ["watch_for", "Watch for"],
  ],
  module: [
    ["purpose", "Why"],
    ["where_it_fits", "Where it fits"],
    ["main_parts", "Main parts"],
    ["flow", "Flow"],
    ["start_here", "Start here"],
  ],
  system: [
    ["purpose", "Why"],
    ["entry_points", "Where it starts"],
    ["architecture", "How it's built"],
    ["main_flow", "Typical use"],
    ["reading_order", "Reading order"],
  ],
};

/** The written explanation of the selected part, shown in the side panel once there is one.
 *  It has no button of its own: the Explain button at the top asks for it (`ask` goes up by
 *  one each press). */
export function Explained({ index, id, askAt }: { index: Index; id: string | null; askAt: number }) {
  const all = index.analysis.explanations;
  const chosen = useLevel();
  // "Simpler" steps this one answer down a level; a new place or level starts over
  const [plainer, setPlainer] = useState<Level | null>(null);
  useEffect(() => setPlainer(null), [id, chosen]);
  const level = plainer ?? chosen;
  const [, setFetched] = useState(0);
  const [state, setState] = useState<"idle" | "busy" | "key" | string>("idle");
  const handled = useRef(askAt);
  useEffect(() => setState("idle"), [id, level]);
  // after the reset above, so its "busy" stands
  useEffect(() => {
    if (plainer && id && !explanationFor(index.analysis, id, plainer)) go(plainer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [plainer]);
  // written for the chosen reader level: switching level shows that level's answer, if any
  const e: Explanation | undefined = id ? explanationFor(index.analysis, id, level) : undefined;
  const go = (at: Level = level) => {
    if (!id) return;
    setState("busy");
    ask({ what: "node", id, level: at })
      .then(({ result }) => {
        keepExplanation(index.analysis, id, at, result as unknown as Explanation);
        setFetched((n) => n + 1);
        setState("idle");
      })
      .catch((err) => setState(err instanceof NeedKey ? "key" : String(err.message ?? err)));
  };
  useEffect(() => {
    if (askAt === handled.current) return;
    handled.current = askAt;
    if (!e && id && isLive) go();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [askAt]);
  const next = simpler(level);
  // only a written answer can be said more plainly; one already cached costs nothing
  const step =
    isLive && id && next && e && e.model !== "analyzer (no AI)"
      ? () => setPlainer(next)
      : undefined;
  if (e)
    return (
      <LevelContext.Provider value={level}>
        <ExplanationCard key={level} e={e} id={id ?? undefined} onSimpler={step} plainer={plainer !== null} />
      </LevelContext.Provider>
    );
  if (!id) return null;
  if (state === "key") return <KeyBox onDone={() => go()} />;
  if (state === "busy") return <p className="muted ex-wait">Writing an explanation…</p>;
  if (state !== "idle") return <p className="error small">{state}</p>;
  return id === "repo" && !isLive && Object.keys(all ?? {}).length === 0 ? (
    <p className="muted small hint">
      For plain-language explanations of every part, run <code>understanding serve analysis.json</code>{" "}
      (live, with your own API key or plan) or <code>understanding explain analysis.json</code>.
    </p>
  ) : null;
}

const EMPTY = /^\s*(none|nothing|nothing unusual|n\/a|no side effects)\.?\s*$/i;
const filled = (v: unknown) =>
  Array.isArray(v) ? v.filter((x) => typeof x === "string" && x.trim() && !EMPTY.test(x)) : typeof v === "string" && v.trim() && !EMPTY.test(v) ? v : null;

type More = { summary: string; context: string; example: string };

/** An explanation kept short: one line, then a chip for each part that has something to say.
 *  Click a chip to open that part; "More context" asks the model to go deeper. */
export function ExplanationCard({
  e: given,
  id,
  lead = true,
  onSimpler,
  plainer = false,
}: {
  e: Explanation;
  id?: string;
  lead?: boolean;
  /** Say it again one reader level plainer; absent at the plainest level. */
  onSimpler?: () => void;
  /** This answer is a plainer one than the chosen level. */
  plainer?: boolean;
}) {
  // simple code is answered by the analyzer with no model; the reader can still ask the AI
  const [asked, setAsked] = useState<Explanation | null>(null);
  const level = useLevel();
  const e = asked ?? given;
  const rows = (SECTIONS[e.level] ?? SECTIONS.function)
    .map(([k, label]) => [k, label, filled(e[k])] as const)
    .filter(([, , v]) => v && (!Array.isArray(v) || v.length));
  const [open, setOpen] = useState<string | null>(null);
  const [more, setMore] = useState<More | null>(null);
  const [state, setState] = useState("");
  useEffect(() => {
    setOpen(null);
    setMore(null);
    setState("");
  }, [id, e]);
  useEffect(() => setAsked(null), [id, given]);
  const noAI = e.model === "analyzer (no AI)";
  const askAI = () => {
    if (!id) return;
    setState("busy-ai");
    ask({ what: "node", id, force: true, level })
      .then(({ result }) => {
        Object.assign(given, result); // keep it for this session, as the helper keeps it on disk
        setAsked(result as unknown as Explanation);
      })
      .catch((err) => setState(String(err.message ?? err)));
  };
  const getMore = () => {
    if (!id) return;
    setOpen("more");
    if (more) return;
    setState("busy");
    ask({ what: "more", id, level })
      .then(({ result }) => (setMore(result as unknown as More), setState("")))
      .catch((err) => setState(String(err.message ?? err)));
  };
  const shown = rows.find(([k]) => k === open);
  return (
    <section className="explained">
      <div className="ex-head">
        <span>Explained</span>
        <span className="tcount">{plainer ? `simpler · ${e.model}` : e.model}</span>
      </div>
      {lead && <p className="ex-lead"><Rich text={e.summary} /></p>}
      <div className="ex-chips">
        {rows.map(([k, label]) => (
          <button key={k} className={`ex-chip sunk${open === k ? " solid" : ""}`} onClick={() => setOpen(open === k ? null : k)}>
            {label}
          </button>
        ))}
        {isLive && id && noAI && (
          <button className="ex-chip sunk" title="This answer came from the code alone. Ask the model instead." onClick={askAI}>
            Ask the AI
          </button>
        )}
        {isLive && id && !noAI && (
          <button className={`ex-chip sunk${open === "more" ? " solid" : ""}`} onClick={() => (open === "more" ? setOpen(null) : getMore())}>
            More context
          </button>
        )}
        {onSimpler && (
          <button className="ex-chip sunk" title="Say it again in plainer words" onClick={onSimpler}>
            Simpler
          </button>
        )}
      </div>
      {state === "busy-ai" && <p className="muted small">Asking the model…</p>}
      {state && state !== "busy" && state !== "busy-ai" && open !== "more" && <p className="error small">{state}</p>}
      {shown && (
        <div className="ex-open">
          {Array.isArray(shown[2]) ? (
            shown[0] === "steps" || shown[0] === "reading_order" ? (
              <ol>{shown[2].map((x, i) => <li key={i}><Rich text={x} /></li>)}</ol>
            ) : (
              <ul className="ex-list">{shown[2].map((x, i) => <li key={i}><Rich text={x} /></li>)}</ul>
            )
          ) : (
            <p><Rich text={shown[2] as string} /></p>
          )}
        </div>
      )}
      {open === "more" && (
        <div className="ex-open">
          {state === "busy" && <p className="muted">Looking wider…</p>}
          {state && state !== "busy" && <p className="error small">{state}</p>}
          {more && (
            <>
              <p><Rich text={more.context} /></p>
              {filled(more.example) && <p className="ex-example"><Rich text={more.example} /></p>}
            </>
          )}
        </div>
      )}
    </section>
  );
}

export function Details({ index, map, selection, theme, onSelect, showImpact, showTrace, traceStep = null, onTraceStep, tray = [], onTrayAdd, onTour, onLesson }: Props) {
  const level = useLevel();
  const T = themeFor(theme, currentLook());
  const [breakdown, setBreakdown] = useState<string | null>(null);
  const [askAt, setAskAt] = useState(0);
  const names = useMemo(
    () => new Set(index.analysis.nodes.filter((n) => n.kind === "class").map((n) => n.name)),
    [index],
  );
  const go = (id: string) => onSelect({ kind: "node", id }, true);
  /** The one Explain button: a function or class opens the breakdown window, where the model
   *  does its work; anything else is explained in this panel. */
  const explainButton = (id: string, kind: string) => {
    const opens = kind === "function" || kind === "class";
    const has = !!index.analysis.explanations?.[id];
    if (!opens && (has || !isLive || !(index.byId.has(id) || id === "repo"))) return null;
    return (
      <button
        className="explain-btn"
        onClick={() => (opens ? setBreakdown(id) : setAskAt((n) => n + 1))}
        title={opens ? "Open the breakdown: the whole thing, then any line or word" : "Explain this in plain words"}
      >
        <span className="engraved">Explain</span>
      </button>
    );
  };
  const goDistrict = (id: string) => onSelect({ kind: "district", id }, true);

  // calls between cities and between districts, counted once
  const flows = useMemo(() => {
    const city = new Map<string, Map<string, number>>(); // source city -> target city -> n
    for (const r of map.roads) {
      if (r.kind !== "calls") continue;
      const m = city.get(r.source) ?? new Map();
      m.set(r.target, (m.get(r.target) ?? 0) + r.edges.length);
      city.set(r.source, m);
    }
    return city;
  }, [map]);
  const cityRow = (id: string, n: number) => {
    const c = map.cityById.get(id)!;
    return { id, label: c.external ? c.label : c.id, color: c.external ? "#94a3b8" : c.color, n };
  };

  let body: React.ReactNode = null;
  // what a function or class touches sits right under its code; for anything else, higher up
  let effectsInBody = false;
  let header: React.ReactNode = null;

  if (selection?.kind === "road") {
    const r = map.roads.find((x) => x.id === selection.id);
    if (r) {
      header = (
        <>
          <h2>{r.source} → {r.target}</h2>
          <p className="muted">{plural(r.edges.length, r.kind === "imports" ? "import" : "call")}</p>
          {level === "simple" && <p className="plain">{KIND_PLAIN.road}</p>}
        </>
      );
      body = (
        <ul>
          {r.edges.map((e, i) => (
            <li key={i}>
              <span className="mono">{e.source} → {e.target}</span>
              <span className={`badge ${e.confidence}`}>{e.confidence}</span>
              <Where ev={e.evidence} />
            </li>
          ))}
        </ul>
      );
    }
  } else if (selection?.kind === "district") {
    const d = map.districts.find((x) => x.id === selection.id);
    if (d) {
      const inD = (id: string) => map.cityById.get(id)?.district === d.id;
      const out = new Map<string, number>();
      const inn = new Map<string, number>();
      for (const [a, m] of flows) {
        for (const [b, n] of m) {
          if (inD(a) && !inD(b)) out.set(b, (out.get(b) ?? 0) + n);
          if (!inD(a) && inD(b)) inn.set(a, (inn.get(a) ?? 0) + n);
        }
      }
      const sort = (m: Map<string, number>) => [...m].sort((x, y) => y[1] - x[1]).map(([id, n]) => cityRow(id, n));
      const cities = map.cities.filter((c) => c.district === d.id);
      header = (
        <>
          <h2><Swatch color={d.color} shape="ring" /> {d.name}</h2>
          <p className="muted">district · {plural(cities.length, "module")} · {cities.reduce((s, c) => s + c.buildings.length, 0)} functions</p>
          {level === "simple" && <p className="plain">{KIND_PLAIN.district}</p>}
        </>
      );
      body = (
        <>
          <Tally title="Calls out to" rows={sort(out)} color={T.out} onPick={go} />
          <Tally title="Called from" rows={sort(inn)} color={T.in} onPick={go} />
        </>
      );
    }
  } else if (selection?.kind === "node") {
    const node = index.byId.get(selection.id);
    if (node) {
      const city = map.cityById.get(node.id);
      const crumbs = ancestors(index, node.id).reverse().slice(1);
      const districtOf = map.cityById.get(map.cityOf.get(node.id) ?? "")?.district;
      const district = map.districts.find((x) => x.id === districtOf);
      header = (
        <>
          <FitLine className="crumbs">
            {district && (
              <button className="link" onClick={() => goDistrict(district.id)}>
                {district.name}
              </button>
            )}
            {crumbs.map((c) => (
              <button key={c} className="link" onClick={() => go(c)}>
                {index.byId.get(c)?.name}
              </button>
            ))}
          </FitLine>
          <h2 className="node-name">{node.name}</h2>
          <p className="muted">
            <span className={`kind ${node.kind}`}>{node.kind}</span>
            {node.path && (
              <span className="mono">
                {" "}
                {node.path}
                {node.line_start ? `:${node.line_start}-${node.line_end}` : ""}
              </span>
            )}
          </p>
          {level === "simple" && KIND_PLAIN[node.kind] && <p className="plain">{KIND_PLAIN[node.kind]}</p>}
          {level === "expert" && <p className="muted mono small">{node.id}</p>}
          {explainButton(node.id, node.kind)}
        </>
      );
      if (city) {
        const out = [...(flows.get(city.id) ?? [])].sort((x, y) => y[1] - x[1]).map(([id, n]) => cityRow(id, n));
        const inn = [...flows]
          .filter(([, m]) => m.has(city.id))
          .map(([a, m]) => cityRow(a, m.get(city.id)!))
          .sort((x, y) => y.n - x.n);
        body = (
          <>
            <Members index={index} id={node.id} onGo={go} />
            <Tally title="Calls out to" rows={out} color={T.out} onPick={go} />
            <Tally title="Called from" rows={inn} color={T.in} onPick={go} />
          </>
        );
      } else {
        const outCalls = (index.out.get(node.id) ?? []).filter((e) => e.kind === "calls");
        const unresolved = index.unresolvedBy.get(node.id) ?? [];
        effectsInBody = true;
        body = (
          <>
            <Code index={index} node={node} />
            <Effects index={index} id={node.id} />
            <Members index={index} id={node.id} onGo={go} />
            {/* keyed on the node, so both start folded shut each time a new building is picked */}
            <CallsOut key={`calls-${node.id}`} index={index} map={map} edges={outCalls} onGo={go} />
            <UsedBy key={`used-${node.id}`} index={index} map={map} node={node} onGo={go} />
            {unresolved.length > 0 && (
              <details className="group">
                <summary>
                  Calls it can't name <span className="tcount">{unresolved.length}</span>
                </summary>
                <ul>
                  {unresolved.map((u, i) => (
                    <li key={i}>
                      <span className="mono">{u.expression}</span>
                      <Where ev={u.evidence} />
                    </li>
                  ))}
                </ul>
              </details>
            )}
          </>
        );
      }
    }
  }

  let foot: ReactNode = null;
  if (!header) {
    const a = index.analysis;
    // background reading sits at the foot of the panel, just above the colour key
    foot = level === "simple" ? null : (
      <div className="panel-foot">
        <details className="explain">
          <summary>Why are some calls unnamed?</summary>
          <p>
            The analyzer reads the code without running it, and it only draws a road when it can
            prove which function a call reaches. It leaves a call unnamed rather than guess. Calls
            on built-in values it can recognise, like <code>name.split()</code> on a string, are left
            out like <code>print()</code>. Most unnamed calls are methods on values whose type it
            can't work out, such as <code>response.json()</code> on a value from an outside library;
            the rest are calls through a variable, a parameter, <code>getattr</code>, or a dict of
            handlers. Click a building to see its own unnamed calls with the source line.
          </p>
        </details>
        {a.errors.length > 0 && (
          <details className="explain">
            <summary>{plural(a.errors.length, "file")} skipped</summary>
            <ul>
              {a.errors.map((e, i) => (
                <li key={i} className="mono small">
                  {e}
                </li>
              ))}
            </ul>
          </details>
        )}
      </div>
    );
    const calls = a.edges.filter((e) => e.kind === "calls");
    header = (
      <>
        <div className="title-row">
          <h2>{a.repo}</h2>
          {explainButton("repo", "repo")}
        </div>
        <p className="muted mono repo-commit">commit {a.commit_sha.slice(0, 12)}</p>
        <RepoOverview index={index} map={map} onGo={go} onDistrict={goDistrict} onTour={onTour} onLesson={onLesson} />
        {level !== "simple" && (
        <details className="explain" open={level === "expert"}>
          <summary>In numbers</summary>
          <p className="summary">{describeSystem(index, map)}</p>
        <ul className="stats">
          <li>
            {plural(a.nodes.filter((n) => n.kind === "module").length, "module")} and{" "}
            {plural(a.nodes.filter((n) => n.kind === "package").length, "package")}
          </li>
          <li>{a.nodes.filter((n) => n.kind === "class").length} classes</li>
          <li>{plural(a.nodes.filter((n) => n.kind === "function").length, "function")}</li>
          <li>
            {calls.filter((e) => e.confidence === "exact").length} exact and{" "}
            {calls.filter((e) => e.confidence === "likely").length} likely calls
          </li>
          <li>{a.unresolved.length} calls left unnamed</li>
        </ul>
        </details>
        )}
      </>
    );
  }

  const summary =
    selection?.kind === "district"
      ? describeDistrict(index, map, selection.id)
      : selection?.kind === "node"
        ? describeNode(index, map, selection.id)
        : "";
  const explainId = selection?.kind === "road" ? null : selection ? selection.id : "repo";
  return (
    <NamesContext.Provider value={names}>
    <aside className="details">
      {header}
      {showTrace && onTraceStep && <TracePanel index={index} map={map} step={traceStep} onStep={onTraceStep} onGo={go} full={!selection} />}
      {!selection && showImpact && <ImpactPanel index={index} onGo={go} />}
      {selection?.kind === "node" && <ImpactNote index={index} id={selection.id} onGo={go} />}
      {selection?.kind === "node" && ["function", "class"].includes(index.byId.get(selection.id)?.kind ?? "") && (
        <details className="neighbours" open>
          <summary className="facts-label">Neighbours</summary>
          <NeighbourMap index={index} id={selection.id} theme={theme} onGo={go} />
        </details>
      )}
      {summary && (
        <div className="summary">
          <div className="facts-label">Analyzed</div>
          {summary}
        </div>
      )}
      <Explained index={index} id={explainId} askAt={askAt} />
      {selection?.kind !== "road" && <Findings index={index} id={selection?.kind === "node" ? selection.id : selection?.kind === "district" ? selection.id : "repo"} onGo={go} />}
      {selection?.kind === "node" && !effectsInBody && <Effects index={index} id={selection.id} />}
      {body}
      {foot}
      <div className="dock">
        <KeyBar index={index} map={map} selection={selection} theme={theme} />
        {selection && onTrayAdd && <SaveControl key={`${selection.kind}:${selection.id}`} selection={selection} items={tray} onAdd={onTrayAdd} />}
      </div>
      {breakdown && index.byId.get(breakdown) && (
        // on the page itself, not inside this panel, so it sits above the top bar and can be
        // moved anywhere on screen
        createPortal(<Breakdown index={index} node={index.byId.get(breakdown)!} onClose={() => setBreakdown(null)} />, document.body)
      )}
    </aside>
    </NamesContext.Provider>
  );
}

/** One line that never wraps: its text shrinks to fit the width (down to a floor), then trims. */
function fitLine(el: HTMLElement | null) {
  if (!el) return;
  // measured from the parts themselves: when it still overflows, the line keeps its right end
  // (the nearest parents) and the far end slips off the left edge
  const wide = () => {
    const kids = [...el.children] as HTMLElement[];
    const gap = parseFloat(getComputedStyle(el).columnGap) || 0;
    return kids.reduce((w, k) => w + k.offsetWidth, 0) + gap * Math.max(0, kids.length - 1);
  };
  let s = 13;
  el.style.fontSize = `${s}px`;
  while (wide() > el.clientWidth + 1 && s > 9.5) {
    s -= 0.5;
    el.style.fontSize = `${s}px`;
  }
  el.classList.toggle("fits", wide() <= el.clientWidth + 1);
}

function FitLine({ className, children }: { className: string; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => fitLine(ref.current));
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => fitLine(el));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return (
    <div ref={ref} className={`${className} fit-line`}>
      {children}
    </div>
  );
}
