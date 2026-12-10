import { useMemo, useState } from "react";
import { Details } from "./Details";
import { Graph } from "./Graph";
import { buildIndex, computeView, REPO, reveal, search, type Index } from "./model";
import type { Analysis, EdgeKind } from "./types";

function initialExpanded(index: Index): Set<string> {
  // Open the repo's top-level packages so the first screen shows modules, not one box.
  const top = index.children.get(REPO) ?? [];
  return new Set(top.filter((id) => index.byId.get(id)?.kind === "package"));
}

export function App({ analysis }: { analysis: Analysis }) {
  const index = useMemo(() => buildIndex(analysis), [analysis]);
  const [expanded, setExpanded] = useState(() => initialExpanded(index));
  const [selected, setSelected] = useState<string | null>(null);
  const [showExternal, setShowExternal] = useState(false);
  const [showImports, setShowImports] = useState(false);
  const [query, setQuery] = useState("");
  const [focus, setFocus] = useState<{ id: string; n: number } | null>(null);

  const view = useMemo(() => {
    const kinds = new Set<EdgeKind>(["calls"]);
    if (showImports) kinds.add("imports");
    return computeView(index, { expanded, edgeKinds: kinds, showExternal });
  }, [index, expanded, showExternal, showImports]);

  const selectedEdge = selected ? (view.edges.find((e) => e.id === selected) ?? null) : null;
  const results = useMemo(() => search(index, query), [index, query]);

  const toggle = (id: string) =>
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const go = (id: string) => {
    if (index.byId.get(id)?.kind === "external") setShowExternal(true);
    setExpanded((prev) => reveal(index, prev, id));
    setSelected(id);
    setFocus((f) => ({ id, n: (f?.n ?? 0) + 1 }));
    setQuery("");
  };

  const expandAll = () =>
    setExpanded(new Set(analysis.nodes.filter((n) => n.kind !== "external").map((n) => n.id)));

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
          <input type="checkbox" checked={showImports} onChange={(e) => setShowImports(e.target.checked)} />{" "}
          imports
        </label>
        <label>
          <input
            type="checkbox"
            checked={showExternal}
            onChange={(e) => setShowExternal(e.target.checked)}
          />{" "}
          outside libraries
        </label>
        <button onClick={expandAll}>Open all</button>
        <button onClick={() => setExpanded(initialExpanded(index))}>Reset</button>
        {selected && index.byId.get(selected)?.kind !== undefined && (index.children.get(selected)?.length ?? 0) > 0 && (
          <button onClick={() => toggle(selected)}>{expanded.has(selected) ? "Close" : "Open"} selected</button>
        )}
      </header>
      <main>
        <Graph view={view} selected={selected} focus={focus} onSelect={setSelected} onToggle={toggle} />
        <Details index={index} selected={selected} edge={selectedEdge} onGo={go} />
      </main>
    </div>
  );
}
