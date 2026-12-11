import { useMemo, useState } from "react";
import { buildCityMap } from "./city";
import { CityScene, type Selection } from "./CityScene";
import { Details } from "./Details";
import { buildIndex, search, type ViewEdge } from "./model";
import type { Analysis, EdgeKind } from "./types";

export function App({ analysis }: { analysis: Analysis }) {
  const index = useMemo(() => buildIndex(analysis), [analysis]);
  const [showExternal, setShowExternal] = useState(false);
  const [showImports, setShowImports] = useState(false);
  const [selection, setSelection] = useState<Selection>(null);
  const [fly, setFly] = useState<{ to: string; n: number } | null>(null);
  const [query, setQuery] = useState("");

  const map = useMemo(() => {
    const kinds = new Set<EdgeKind>(["calls"]);
    if (showImports) kinds.add("imports");
    return buildCityMap(index, { edgeKinds: kinds, showExternal });
  }, [index, showExternal, showImports]);

  const results = useMemo(() => search(index, query), [index, query]);
  const flyTo = (to: string) => setFly((f) => ({ to, n: (f?.n ?? 0) + 1 }));

  const go = (id: string) => {
    if (index.byId.get(id)?.kind === "external") setShowExternal(true);
    setSelection({ kind: "node", id });
    flyTo(id);
    setQuery("");
  };

  let edge: ViewEdge | null = null;
  if (selection?.kind === "road") {
    const r = map.roads.find((x) => x.id === selection.id);
    if (r) edge = { id: r.id, source: r.source, target: r.target, kind: r.kind, edges: r.edges, allLikely: r.likely };
  }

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
        <button onClick={() => flyTo("home")}>Reset view</button>
        <button onClick={() => flyTo("top")}>Top view</button>
      </header>
      <main>
        <CityScene map={map} index={index} selection={selection} fly={fly} onSelect={setSelection} />
        <Details
          index={index}
          selected={selection?.kind === "node" ? selection.id : null}
          edge={edge}
          onGo={go}
        />
      </main>
    </div>
  );
}
