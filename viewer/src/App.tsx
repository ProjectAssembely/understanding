import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { buildCityMap } from "./city";
import { seriousFindings } from "./findings";
import { CityScene, type Selection } from "./CityScene";
import { MiniMap } from "./MiniMap";
import { TrayPanel } from "./Tray";
import { Start } from "./Start";
import { BarSettings, useBarShown } from "./BarSettings";
import { ViewMenu } from "./ViewMenu";
import { applyLook, savedLook, sceneLook, type LookName } from "./looks";
import { MonitorScreen, useLiveRun } from "./Monitor";
import { Lesson } from "./Lesson";
import { TourCard } from "./Tour";
import { Radio } from "./front-end/Radio";
import { Ambient } from "./front-end/ambient";
import { FOCUS_KEY, focusOn, readFocusChoice, type FocusChoice } from "./focus";
import { LEVELS, LevelContext, savedLevel, storeLevel, type Level } from "./level";
import { buildTour, startPlace } from "./tour";
import { answerLocally, isQuestion } from "./question";
import { AnswerView, askQuestion, type Answer } from "./Ask";
import { isLive, NeedKey } from "./live";
import { loadTray, saveTray, type TrayItem } from "./tray";
import { openingLines } from "./opening";
import { addVisited, loadVisited, saveVisited } from "./visited";
import { Details, SystemTree, TreeSearch } from "./Details";
import { buildIndex, search } from "./model";
import type { Shape, ThemeName } from "./theme";
import type { Analysis, EdgeKind } from "./types";

const saved = (k: string, fallback: string) => {
  try {
    return localStorage.getItem(k) ?? fallback;
  } catch {
    return fallback; // file:// pages may refuse storage
  }
};
const save = (k: string, v: string) => {
  try {
    localStorage.setItem(k, v);
  } catch {
    /* ignore */
  }
};

/** First nap after 10 s idle; once it has napped and been woken, it naps again after 3 s idle. */
export const FIRST_NAP_MS = 10_000;
export const NEXT_NAP_MS = 3_000;
/** How long the opening summary stays before it fades. */
export const OPENING_MS = 9_000;
/** How long it stays after the pointer leaves it. */
export const OPENING_AFTER_HOVER_MS = 5_000;

/**
 * A toolbar that gets out of the way. It stays awake while the pointer is on it or something in
 * it has focus; it wakes when the pointer comes near the top of the map.
 */
function useSleepyBar() {
  const bar = useRef<HTMLDivElement | null>(null);
  const [awake, setAwake] = useState(true);
  const napped = useRef(false);
  const timer = useRef<number | undefined>(undefined);
  const busy = () => {
    const el = bar.current;
    return !!el && (el.matches(":hover") || el.contains(document.activeElement));
  };
  const arm = useCallback(() => {
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(
      () => {
        if (busy()) return arm();
        napped.current = true;
        setAwake(false);
      },
      napped.current ? NEXT_NAP_MS : FIRST_NAP_MS,
    );
  }, []);
  const wake = useCallback(() => {
    setAwake(true);
    arm();
  }, [arm]);
  useEffect(() => {
    arm();
    return () => window.clearTimeout(timer.current);
  }, [arm]);
  return { bar, awake, wake, poke: arm };
}

const NAV_W = 300;
const DETAILS_W = 420;
/** How narrow or wide each side panel may be dragged. */
export const NAV_RANGE: [number, number] = [220, 560];
export const DETAILS_RANGE: [number, number] = [320, 760];
/** The least map width left between the panels while dragging (the top bar needs it). */
const MIN_MAP_W = 680;
const clampW = (w: number, [lo, hi]: [number, number]) => Math.round(Math.min(hi, Math.max(lo, w)));

export function App({ analysis }: { analysis: Analysis }) {
  const index = useMemo(() => buildIndex(analysis), [analysis]);
  const [showExternal, setShowExternal] = useState(false);
  // findings show by default when anything above "low" was flagged
  // only findings that matter count: low-severity hits and hits in tests or docs are notes
  const serious = useMemo(() => seriousFindings(index), [index]);
  const findingCount = serious.length;
  const [showFindings, setShowFindings] = useState(() => findingCount > 0);
  const [showImports, setShowImports] = useState(false);
  // a saved change impact shows as soon as the map opens
  const changedCount = analysis.impact?.changed.length ?? 0;
  const [showImpact, setShowImpact] = useState(() => !!analysis.impact);
  // a saved recording shows too, unless a change impact is showing
  const [showTrace, setShowTrace] = useState(() => !!analysis.trace && !analysis.impact);
  const [traceStep, setTraceStep] = useState<number | null>(null);
  const [peek, setPeek] = useState<{ id: string; x: number; y: number } | null>(null);
  // the saved-for-later tray, kept in this browser per repo
  const [tray, setTrayItems] = useState<TrayItem[]>(() => loadTray(analysis.repo));
  const [trayOpen, setTrayOpen] = useState(false);
  const [startOpen, setStartOpen] = useState(false);
  const [atMonitor, setAtMonitor] = useState(false);
  const [barShown, setBarShown] = useBarShown();
  const stageRef = useRef<HTMLElement | null>(null);
  // the radio: Spotify's player for the reader's playlist, at the foot of the map
  const [radioOn, setRadioOn] = useState(() => saved("understanding.radio", "off") === "on");
  const [musicPlaying, setMusicPlaying] = useState(false);
  // the guided tour: a stop index while it runs
  const [tourAt, setTourAt] = useState<number | null>(null);
  // a building clicked on the map during the tour: it can answer "where does the work go next?"
  const [tourPick, setTourPick] = useState<{ id: string; n: number } | null>(null);
  // the lesson: the story on a plain full-screen board, from this stop (null while closed)
  const [lessonAt, setLessonAt] = useState<number | null>(null);
  const [level, setLevelState] = useState<Level>(savedLevel);
  // Focus: the sky's decoration and background sound put away, the Less view kept (focus.ts)
  const [focusChoice, setFocusChoice] = useState<FocusChoice>(() => readFocusChoice(saved(FOCUS_KEY, "")));
  const focus = focusOn(focusChoice, level);
  const setLevel = (l: Level) => {
    setLevelState(l);
    storeLevel(l);
  };
  const setTray = (items: TrayItem[]) => {
    setTrayItems(items);
    saveTray(analysis.repo, items);
  };
  const [selection, setSelection] = useState<Selection>(null);
  const [visited, setVisited] = useState<string[]>(() => loadVisited(analysis.repo));
  const [fly, setFly] = useState<{ to: string; n: number } | null>(null);
  const [query, setQuery] = useState("");
  const [theme, setTheme] = useState<ThemeName>(() => (saved("understanding.look", "light") === "dark" ? "dark" : "light"));
  // the map always opens on the flat board; the globe is a switch for this visit only
  const [shape, setShape] = useState<Shape>("flat");
  // the look (View menu): the original unless the reader chose another in this browser
  const [look, setLookState] = useState<LookName>(() => {
    const l = savedLook();
    document.documentElement.dataset.look = l;
    return l;
  });
  const setLook = (l: LookName) => {
    applyLook(l);
    setLookState(l);
  };
  // Less: tests off the map, only the most-used modules named, and a selection fades the rest
  const [less, setLess] = useState(() => saved("understanding.less", "less") !== "more");
  const [navOpen, setNavOpen] = useState(() => saved("understanding.nav", "closed") === "open");
  // both side panels can be dragged wider or narrower by their inner edge; the width is kept
  const [navW, setNavW] = useState(() => clampW(Number(saved("understanding.navw", String(NAV_W))) || NAV_W, NAV_RANGE));
  const [detW, setDetW] = useState(() => clampW(Number(saved("understanding.detw", String(DETAILS_W))) || DETAILS_W, DETAILS_RANGE));
  useEffect(() => save("understanding.navw", String(navW)), [navW]);
  useEffect(() => save("understanding.detw", String(detW)), [detW]);
  const dragEdge = (side: "nav" | "details") => (e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    const el = e.currentTarget;
    el.setPointerCapture(e.pointerId);
    el.classList.add("dragging");
    const x0 = e.clientX;
    const w0 = side === "nav" ? navW : detW;
    const move = (m: PointerEvent) => {
      const dx = m.clientX - x0;
      // keep enough map between the panels for the top bar to fit
      const room = (other: number) => window.innerWidth - other - MIN_MAP_W;
      if (side === "nav") setNavW(clampW(Math.min(w0 + dx, room(detW)), NAV_RANGE));
      else setDetW(clampW(Math.min(w0 - dx, room(navOpen ? navW : 0)), DETAILS_RANGE));
    };
    const up = () => {
      el.classList.remove("dragging");
      el.removeEventListener("pointermove", move);
      el.removeEventListener("pointerup", up);
      el.removeEventListener("pointercancel", up);
    };
    el.addEventListener("pointermove", move);
    el.addEventListener("pointerup", up);
    el.addEventListener("pointercancel", up);
  };
  const { bar, awake, wake, poke } = useSleepyBar();
  // Imports and Libraries sit just right of the System button; the top bar centres itself in the
  // room that is left. Both follow the System label as it fades in and out.
  const navBtn = useRef<HTMLButtonElement | null>(null);
  const layersRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const layers = layersRef.current;
    const stage = layers?.parentElement;
    if (!layers || !stage) return;
    let frame = 0;
    const place = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const base = stage.getBoundingClientRect().left;
        const btn = navBtn.current?.isConnected ? navBtn.current.getBoundingClientRect() : null;
        const left = btn ? btn.right - base + 10 : 14;
        layers.style.left = `${left}px`;
        stage.style.setProperty("--top-left", `${left + layers.offsetWidth + 12}px`);
        // the top bar must fit between the panels: squeeze the search box first, then the
        // spacing, then the type, one step at a time until nothing spills over
        const bar = stage.querySelector<HTMLElement>(".toolbar");
        if (bar) {
          let fit = 0;
          bar.classList.add("fitting"); // no width animations while measuring
          bar.dataset.fit = "0";
          while (fit < 4 && bar.scrollWidth > bar.clientWidth + 1) bar.dataset.fit = String(++fit);
          void bar.offsetWidth;
          bar.classList.remove("fitting");
        }
      });
    };
    const ro = new ResizeObserver(place);
    ro.observe(layers);
    ro.observe(stage);
    if (navBtn.current) ro.observe(navBtn.current);
    const bar = stage.querySelector<HTMLElement>(".toolbar");
    if (bar) ro.observe(bar);
    place();
    // the bar's width changes once its fonts arrive (some load only when first used)
    document.fonts?.ready.then(place);
    const late = [400, 1500].map((ms) => window.setTimeout(place, ms));
    return () => {
      ro.disconnect();
      cancelAnimationFrame(frame);
      late.forEach((t) => window.clearTimeout(t));
    };
  }, [navOpen]);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    save("understanding.look", theme);
  }, [theme]);
  useEffect(() => {
    save("understanding.less", less ? "less" : "more");
  }, [less]);
  useEffect(() => {
    save("understanding.nav", navOpen ? "open" : "closed");
  }, [navOpen]);
  useEffect(() => {
    save("understanding.radio", radioOn ? "on" : "off");
  }, [radioOn]);
  // quiet sound when no music is playing: birds and water by day, soft jazz at night
  const [soundOn, setSoundOn] = useState(() => saved("understanding.sound", "on") === "on");
  const [volume, setVolume] = useState(() => {
    const v = Number(saved("understanding.volume", "0.6"));
    return Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 0.6;
  });
  const ambient = useRef<Ambient | null>(null);
  useEffect(() => {
    save("understanding.sound", soundOn ? "on" : "off");
    ambient.current ??= new Ambient();
    const a = ambient.current;
    a.setVolume(volume);
    if (soundOn && !focus && !musicPlaying && lessonAt === null) a.start(theme === "dark" ? "night" : "day");
    else a.stop();
  }, [soundOn, focus, musicPlaying, theme, lessonAt === null]); // eslint-disable-line react-hooks/exhaustive-deps
  const chooseFocus = (on: boolean) => {
    setFocusChoice(on ? "on" : "off");
    save(FOCUS_KEY, on ? "on" : "off");
    if (on) setLess(true);
  };
  useEffect(() => {
    if (focus) setLess(true);
  }, [focus]);
  useEffect(() => {
    ambient.current?.setVolume(volume);
    save("understanding.volume", String(volume));
  }, [volume]);
  useEffect(() => {
    // browsers only let sound start after a click or key press: a remembered "on" waits for one
    const wakeSound = () => ambient.current?.wake();
    window.addEventListener("pointerdown", wakeSound);
    window.addEventListener("keydown", wakeSound);
    return () => {
      window.removeEventListener("pointerdown", wakeSound);
      window.removeEventListener("keydown", wakeSound);
      ambient.current?.stop();
    };
  }, []);

  // with Findings on, test files that have findings stay on the map in the Less view
  const flaggedModules = useMemo(() => {
    const out = new Set<string>();
    for (const f of serious) {
      let n = f.node ? index.byId.get(f.node) : undefined;
      while (n && n.kind !== "module") n = n.parent ? index.byId.get(n.parent) : undefined;
      if (n) out.add(n.id);
    }
    return out;
  }, [serious, index]);
  const map = useMemo(() => {
    const kinds = new Set<EdgeKind>(["calls"]);
    if (showImports) kinds.add("imports");
    // the globe always has room for the outside libraries: greyed out until switched on
    return buildCityMap(index, { edgeKinds: kinds, showExternal: showExternal || shape === "sphere", wide: shape === "sphere", hideTests: less, keep: showFindings ? flaggedModules : undefined, palette: { cities: sceneLook(look, theme).palette, districts: sceneLook(look, theme).districts } });
  }, [index, showExternal, showImports, shape, less, showFindings, flaggedModules, look, theme]);
  // the sky monitor: a run of the repo in the sandbox, traced live on the board
  const liveRun = useLiveRun(index, map);
  useEffect(() => {
    if (shape !== "flat") setAtMonitor(false);
  }, [shape]);
  const monitorScreen = useMemo(() => ({ lines: liveRun.lines, status: liveRun.status }), [liveRun.lines, liveRun.status]);

  // a question in the search bar: matched on the map at once, from the analysis alone; the
  // AI is asked only when the reader presses Ask
  const asking = isQuestion(query);
  const results = useMemo(() => (asking ? [] : search(index, query)), [index, query, asking]);
  const matches = useMemo(() => (asking ? answerLocally(index, query) : []), [index, query, asking]);
  const [ai, setAi] = useState<{ q: string; a?: Answer; state: string } | null>(null);
  const aiNow = ai && ai.q === query.trim() ? ai : null;
  const askAI = () => {
    const q = query.trim();
    if (!isLive || !q) return;
    setAi({ q, state: "busy" });
    askQuestion(q, level, undefined, matches.map((m) => m.node.id))
      .then((a) => setAi({ q, a, state: "idle" }))
      .catch((e) => setAi({ q, state: e instanceof NeedKey ? "Add your API key in the Explain window first." : String(e.message ?? e) }));
  };
  const marked = !asking || selection ? [] : aiNow?.a?.places.length ? aiNow.a.places : matches.map((m) => m.node.id);
  const flyTo = (to: string) => setFly((f) => ({ to, n: (f?.n ?? 0) + 1 }));

  const select = (s: Selection, andFly = false) => {
    if (s?.kind === "node" && index.byId.get(s.id)?.kind === "external") setShowExternal(true);
    // a test asked for by name brings the tests back
    if (s?.kind === "node" && [...map.hidden].some((h) => s.id === h || s.id.startsWith(`${h}.`))) setLess(false);
    setSelection(s);
    if (s?.kind === "node")
      setVisited((v) => {
        const next = addVisited(v, s.id);
        if (next !== v) saveVisited(analysis.repo, next);
        return next;
      });
    if (andFly) flyTo(s && s.kind !== "road" ? s.id : "home");
  };
  const go = (id: string) => {
    select({ kind: "node", id }, true);
    setQuery("");
  };
  const tour = useMemo(() => (tourAt === null ? [] : buildTour(index, map)), [index, map, tourAt === null]); // eslint-disable-line react-hooks/exhaustive-deps
  const tourGo = (i: number, stops = tour) => {
    const st = stops[i];
    if (!st) return;
    setTourAt(i);
    if (st.at === "home") {
      select(null);
      flyTo("home");
    } else select(st.at, true);
  };
  const startTour = () => tourGo(0, buildTour(index, map));
  const pin = useMemo(() => startPlace(index, map), [index, map]);

  // the opening summary: three sentences on load, then it fades out (or at the first click)
  const opening = useMemo(() => openingLines(index, map, pin), [index]); // eslint-disable-line react-hooks/exhaustive-deps
  const [openingOn, setOpeningOn] = useState(true);
  // while the pointer rests on it, it stays; once the pointer leaves, it fades 5 s later
  const [openingHover, setOpeningHover] = useState<"never" | "on" | "left">("never");
  useEffect(() => {
    if (!openingOn || openingHover === "on") return;
    const t = window.setTimeout(() => setOpeningOn(false), openingHover === "left" ? OPENING_AFTER_HOVER_MS : OPENING_MS);
    return () => window.clearTimeout(t);
  }, [openingOn, openingHover]);
  useEffect(() => {
    if (selection) setOpeningOn(false);
  }, [selection]);

  // wake the toolbar when the pointer comes near the top edge of the map
  const onStageMove = (e: React.PointerEvent<HTMLElement>) => {
    const top = e.currentTarget.getBoundingClientRect().top;
    if (e.clientY - top < 56 && !awake) wake();
  };

  return (
    <LevelContext.Provider value={level}>
    <div className={`app level-${level}`}>
      <main ref={stageRef} onPointerMove={onStageMove} style={{ ["--navw" as string]: `${navOpen ? navW : 0}px`, ["--navfull" as string]: `${navW}px`, ["--detw" as string]: `${detW}px` }}>
        <CityScene
          map={map}
          index={index}
          selection={selection}
          fly={fly}
          onSelect={(s) => {
            if (tourAt !== null && s?.kind === "node") setTourPick((p) => ({ id: s.id, n: (p?.n ?? 0) + 1 }));
            select(s);
          }}
          theme={theme}
          shape={shape}
          less={less}
          focus={focus}
          look={look}
          paused={lessonAt !== null}
          libraries={showExternal}
          showFindings={showFindings}
          showImpact={showImpact}
          showTrace={showTrace}
          traceStep={showTrace ? traceStep : null}
          onPeek={setPeek}
          marked={marked}
          visited={visited}
          startPin={pin}
          onStartPin={startTour}
          insets={{ left: navOpen ? navW : 0, right: detW }}
          atMonitor={atMonitor}
          onLook={isLive && shape === "flat" ? setAtMonitor : undefined}
          screen={monitorScreen}
          live={liveRun.trace}
        />
        {atMonitor && <MonitorScreen run={liveRun} />}
        <aside className={`nav${navOpen ? "" : " closed"}`} aria-hidden={!navOpen}>
          <div className="nav-head">
            <span>System</span>
            <button className="icon" onClick={() => setNavOpen(false)} title="Hide the system panel" aria-label="Hide the system panel">
              ‹
            </button>
          </div>
          <TreeSearch index={index} map={map} onSelect={select} />
          <SystemTree index={index} map={map} selection={selection} onSelect={select} />
        </aside>
        <div className="stage">
          {!navOpen && (
            <button ref={navBtn} className={`nav-open${awake ? "" : " quiet"}`} onClick={() => setNavOpen(true)} title="Show the system panel" aria-label="Show the system panel">
              <svg className="burger" viewBox="0 0 20 20" aria-hidden>
                <path d="M3 4h14M3 8h14M3 12h14M3 16h14" />
              </svg>
              <span className="nav-open-label" aria-hidden>System</span>
            </button>
          )}
          <button
            className={`nav-open sound-btn${soundOn && !focus ? " on" : ""}`}
            onClick={() => {
              // start or stop inside the click itself: some browsers only allow sound from there
              ambient.current ??= new Ambient();
              const on = soundOn && !focus;
              if (on) ambient.current.stop();
              else if (!musicPlaying) ambient.current.start(theme === "dark" ? "night" : "day");
              if (focus) chooseFocus(false);
              setSoundOn(!on);
            }}
            aria-pressed={soundOn && !focus}
            title={soundOn && !focus ? "Sound off" : focus ? "Focus is on, so the sound is off. Click to turn sound on (and focus off)" : musicPlaying ? "Quiet nature sounds by day, soft jazz at night, when your music stops" : "Quiet nature sounds by day, soft jazz at night"}
            aria-label={soundOn && !focus ? "Sound off" : "Sound on"}
          >
            <svg className="burger" viewBox="0 0 20 20" aria-hidden>
              <path className="speaker" d="M3 7.5h3l4-3.5v12l-4-3.5H3z" />
              {soundOn && !focus ? <path d="M13 7.2a4 4 0 0 1 0 5.6M15.4 5a7.2 7.2 0 0 1 0 10" /> : <path d="M13.5 8l4 4M17.5 8l-4 4" />}
            </svg>
          </button>
          <label className={`sound-slider${soundOn && !focus ? "" : " off"}`} title="Background sound volume">
            <input
              type="range"
              min={0}
              max={100}
              value={Math.round(volume * 100)}
              onChange={(e) => {
                setVolume(Number(e.target.value) / 100);
                if (!soundOn || focus) {
                  if (focus) chooseFocus(false);
                  ambient.current ??= new Ambient();
                  if (!musicPlaying) ambient.current.start(theme === "dark" ? "night" : "day");
                  setSoundOn(true);
                }
              }}
              aria-label="Background sound volume"
            />
          </label>
          <div className={`bar-handle${awake ? "" : " show"}`} onPointerEnter={wake} onClick={wake} aria-hidden />
          <div
            ref={bar}
            className={`toolbar${awake ? "" : " asleep"}`}
            onPointerMove={poke}
            onKeyDown={poke}
            onFocus={wake}
          >
            {barShown.search && <div className="search">
              <span className="glass" aria-hidden>⌕</span>
              <input
                placeholder="Search, or ask a question"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && asking) askAI();
                  if (e.key === "Escape") setQuery("");
                }}
              />
              {asking && (
                <div className="results asked">
                  <div className="asked-head">
                    {matches.length ? "Lit up on the map:" : "Nothing on the map matches those words."}
                    {isLive && (
                      <button className="sunk" onClick={askAI} disabled={aiNow?.state === "busy"}>
                        {aiNow?.state === "busy" ? "Asking…" : "Ask the AI"}
                      </button>
                    )}
                  </div>
                  {aiNow?.a && <div className="ask"><AnswerView
                        index={index}
                        a={aiNow.a}
                        onGo={go}
                        level={level}
                        again={(l) => askQuestion(aiNow.q, l, undefined, matches.map((m) => m.node.id))}
                      /></div>}
                  {aiNow && aiNow.state !== "idle" && aiNow.state !== "busy" && <p className="muted small">{aiNow.state}</p>}
                  <ul>
                    {matches.map((m) => (
                      <li key={m.node.id}>
                        <button onClick={() => go(m.node.id)}>
                          <span className={`kind ${m.node.kind}`}>{m.node.kind}</span> {m.node.id}
                          <span className="why">{m.why}</span>
                        </button>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              {results.length > 0 && (
                <ul className="results">
                  {results.map((n) => (
                    <li key={n.id}>
                      <button onClick={() => go(n.id)}>
                        <span className={`kind ${n.kind}`}>{n.kind}</span> {n.id}
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>}
            {isLive && barShown.load && (
              <button className="tray-btn" onClick={() => setStartOpen(true)} title="Load another repository to map, or change the model that writes explanations">
                Load
              </button>
            )}
            {barShown.saved && <button className={`tray-btn${trayOpen ? " on" : ""}`} onClick={() => setTrayOpen(!trayOpen)} title="Things saved for later, and the work list for an agent. Pick a place and press Save to add one.">
              Saved{tray.length > 0 && <span className="tcount">{tray.length}</span>}
            </button>}
            {barShown.radio && <button className={`tray-btn${radioOn ? " on" : ""}`} onClick={() => setRadioOn(!radioOn)} aria-pressed={radioOn} title={radioOn ? "Turn the radio off" : "Play a Spotify playlist while you look around"}>
              Radio
            </button>}
            {barShown.level && <select className="level" value={level} onChange={(e) => setLevel(e.target.value as Level)} aria-label="How much you know about code" title={LEVELS.find((l) => l.id === level)?.hint}>
              {LEVELS.map((l) => <option key={l.id} value={l.id}>{l.label}</option>)}
            </select>}
            {barShown.lesson && <button className="tray-btn" onClick={() => setLessonAt(0)} title="A lesson on a plain dark board: the repo's story drawn one idea at a time, with the map put away">
              Lesson
            </button>}
            {barShown.focus && <div className="seg" role="group" aria-label="Focus">
              <button
                className={focus ? "on" : ""}
                aria-pressed={focus}
                onClick={() => chooseFocus(!focus)}
                title={
                  focus
                    ? "Focus is on: the sky's decoration and the background sound are put away, so only the code catches your eye. Click to bring them back."
                    : "Focus: put away the sky's decoration and the background sound while you learn the code."
                }
              >
                Focus
              </button>
            </div>}
            {barShown.less && <div className="seg" role="group" aria-label="How much to show">
              <button
                className="on"
                aria-pressed={less}
                onClick={() => setLess(!less)}
                title={
                  less
                    ? "Showing less: tests hidden, only the most-used modules named, and picking a place fades what it doesn't touch. Click for more."
                    : "Showing more: every module, tests too, and nothing fades. Click for less."
                }
              >
                {less ? "Less" : "More"}
              </button>
            </div>}
            {barShown.shape && <ViewMenu shape={shape} onShape={setShape} look={look} onLook={setLook} />}
            {barShown.camera && <div className="seg" role="group" aria-label="Camera">
              <button onClick={() => flyTo("home")} title="Reset view">Reset</button>
              <button onClick={() => flyTo("top")} title="Look straight down">Top</button>
            </div>}
            {barShown.theme && <button
              className="icon round"
              onClick={() => setTheme(theme === "dark" ? "light" : "dark")}
              title={theme === "dark" ? "Light mode" : "Dark mode"}
              aria-label={theme === "dark" ? "Light mode" : "Dark mode"}
            >
              {theme === "dark" ? "☀" : "☾"}
            </button>}
            <BarSettings shown={barShown} onChange={setBarShown} />
          </div>
          {radioOn && <Radio dark={theme === "dark"} onPlaying={setMusicPlaying} onClose={() => setRadioOn(false)} />}
          <div ref={layersRef} className="layers" role="group" aria-label="Show on the map">
            <button className={`layer${showImports ? " on" : ""}`} aria-pressed={showImports} onClick={() => setShowImports(!showImports)} title="Show which modules import which">
              Imports
            </button>
            <button className={`layer${showExternal ? " on" : ""}`} aria-pressed={showExternal} onClick={() => setShowExternal(!showExternal)} title="Show the outside libraries the code uses">
              Libraries
            </button>
            {analysis.impact && (
              <button
                className={`layer impact${showImpact ? " on" : ""}`}
                aria-pressed={showImpact}
                onClick={() => {
                  setShowImpact(!showImpact);
                  if (!showImpact) {
                    setShowTrace(false);
                    select(null, false);
                  }
                }}
                title="Show what the change touches: changed code glows, and what depends on it glows paler the further away it is"
              >
                Changes <span className="tcount">{changedCount}</span>
              </button>
            )}
            {analysis.trace && (
              <button
                className={`layer trace${showTrace ? " on" : ""}`}
                aria-pressed={showTrace}
                onClick={() => {
                  setShowTrace(!showTrace);
                  if (!showTrace) {
                    setShowImpact(false);
                    select(null, false);
                  }
                }}
                title="Show a recorded run: where its time went, and play it one call at a time"
              >
                Run <span className="tcount">{analysis.trace.calls.length}</span>
              </button>
            )}
          </div>
        </div>
        {findingCount > 0 && (
          // findings: a caution sign at the bottom right of the map, just left of the side panel;
          // an outline you can see through when off, solid when on
          <button
            className={`caution${showFindings ? " on" : ""}`}
            aria-pressed={showFindings}
            aria-label={`Findings: ${findingCount}`}
            onClick={() => setShowFindings(!showFindings)}
            title={`${findingCount} findings: red for malicious code, orange for likely bugs, yellow for logic errors`}
          >
            <svg viewBox="0 0 48 44" width="30" height="28" aria-hidden>
              <path className="tri" d="M17 40 H8.5 Q3 40 5.6 35.2 L19.6 8.6 Q24 1.5 28.4 8.6 L42.4 35.2 Q45 40 39.5 40 H31" />
              <path className="bang" d="M24 14.5 v13" />
              <circle className="dot" cx="24" cy="38.5" r="2.3" />
            </svg>
            <span className="caution-n">{findingCount}</span>
          </button>
        )}
        {startOpen && <Start onClose={() => setStartOpen(false)} />}
        {trayOpen && (
          <div className="tray-wrap" style={{ left: navOpen ? navW + 12 : 12 }}>
            <TrayPanel index={index} items={tray} onChange={setTray} onGo={(s) => select(s)} onClose={() => setTrayOpen(false)} />
          </div>
        )}
        <div className={`opening${openingOn ? "" : " gone"}`} role="status" aria-hidden={!openingOn} onPointerDown={() => setOpeningOn(false)} onPointerEnter={() => setOpeningHover("on")} onPointerLeave={() => setOpeningHover("left")}>
          {opening.map((l, i) => (
            <p key={i}>{l}</p>
          ))}
        </div>
        {tourAt !== null && tour.length > 0 && <TourCard index={index} stops={tour} at={tourAt} onAt={(i) => tourGo(i)} onClose={() => setTourAt(null)} onGo={(id) => select({ kind: "node", id }, true)} onFullScreen={(i) => {
          setTourAt(null);
          setLessonAt(i);
        }} mapPick={tourPick} same={(a, b) => a === b || (!!map.buildingOf.get(a) && map.buildingOf.get(a) === map.buildingOf.get(b))} />}
        {peek && <MiniMap index={index} id={peek.id} x={peek.x} y={peek.y} theme={theme} />}
        {navOpen && (
          <div className="resizer" style={{ left: navW - 4 }} onPointerDown={dragEdge("nav")} onDoubleClick={() => setNavW(NAV_W)} title="Drag to make the panel wider or narrower (double-click resets)" role="separator" aria-orientation="vertical" aria-label="Resize the system panel" />
        )}
        <div className="resizer" style={{ right: detW - 4 }} onPointerDown={dragEdge("details")} onDoubleClick={() => setDetW(DETAILS_W)} title="Drag to make the panel wider or narrower (double-click resets)" role="separator" aria-orientation="vertical" aria-label="Resize the details panel" />
        <Details index={index} map={map} selection={selection} theme={theme} onSelect={select} showImpact={showImpact} showTrace={showTrace} traceStep={traceStep} onTraceStep={setTraceStep} tray={tray} onTrayAdd={(t) => setTray([...tray, t])} onTour={startTour} onLesson={() => setLessonAt(0)} />
        {lessonAt !== null && (
          <Lesson
            index={index}
            map={map}
            start={lessonAt}
            onClose={() => setLessonAt(null)}
            onMap={(i) => {
              setLessonAt(null);
              tourGo(i, buildTour(index, map));
            }}
          />
        )}
      </main>
    </div>
    </LevelContext.Provider>
  );
}
