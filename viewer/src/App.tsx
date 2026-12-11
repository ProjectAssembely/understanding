import { useEffect, useMemo, useState } from "react";
import { buildCityMap } from "./city";
import { CityScene, type Selection } from "./CityScene";
import { Details } from "./Details";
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

export function App({ analysis }: { analysis: Analysis }) {
  const index = useMemo(() => buildIndex(analysis), [analysis]);
  const [showExternal, setShowExternal] = useState(false);
  const [showImports, setShowImports] = useState(false);
  const [selection, setSelection] = useState<Selection>(null);
  const [fly, setFly] = useState<{ to: string; n: number } | null>(null);
  const [query, setQuery] = useState("");
  const [theme, setTheme] = useState<ThemeName>(() => (saved("understanding.theme", "dark") === "light" ? "light" : "dark"));
  const [shape, setShape] = useState<Shape>(() => (saved("understanding.shape", "flat") === "sphere" ? "sphere" : "flat"));

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    save("understanding.theme", theme);
  }, [theme]);
  useEffect(() => {
    save("understanding.shape", shape);
  }, [shape]);

  const map = useMemo(() => {
    const kinds = new Set<EdgeKind>(["calls"]);
    if (showImports) kinds.add("imports");
    return buildCityMap(index, { edgeKinds: kinds, showExternal });
  }, [index, showExternal, showImports]);

  const results = useMemo(() => search(index, query), [index, query]);
  const flyTo = (to: string) => setFly((f) => ({ to, n: (f?.n ?? 0) + 1 }));

  const select = (s: Selection, andFly = false) => {
    if (s?.kind === "node" && index.byId.get(s.id)?.kind === "external") setShowExternal(true);
    setSelection(s);
    if (andFly) flyTo(s && s.kind !== "road" ? s.id : "home");
  };
  const go = (id: string) => {
    select({ kind: "node", id }, true);
    setQuery("");
  };

  return (
    <div className="app">
      <header>
        <strong>Understanding</strong>
        <span className="repo">{analysis.repo}</span>
        <div className="search">
          <input
            placeholder="Find a module, class or function"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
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
        </div>
        <label>
          <input type="checkbox" checked={showImports} onChange={(e) => setShowImports(e.target.checked)} /> imports
        </label>
        <label>
          <input type="checkbox" checked={showExternal} onChange={(e) => setShowExternal(e.target.checked)} />{" "}
          outside libraries
        </label>
        <div className="seg" role="group" aria-label="Map shape">
          <button className={shape === "flat" ? "on" : ""} onClick={() => setShape("flat")}>Flat</button>
          <button className={shape === "sphere" ? "on" : ""} onClick={() => setShape("sphere")}>Sphere</button>
        </div>
        <button onClick={() => flyTo("home")}>Reset view</button>
        <button onClick={() => flyTo("top")}>Top view</button>
        <button onClick={() => setTheme(theme === "dark" ? "light" : "dark")}>{theme === "dark" ? "Light" : "Dark"} mode</button>
      </header>
      <main>
        <CityScene map={map} index={index} selection={selection} fly={fly} onSelect={(s) => select(s)} theme={theme} shape={shape} />
        <Details index={index} map={map} selection={selection} theme={theme} onSelect={select} />
      </main>
    </div>
  );
}
