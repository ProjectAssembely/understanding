import type { Index, ViewEdge } from "./model";
import { ancestors } from "./model";
import type { Evidence, GEdge } from "./types";

interface Props {
  index: Index;
  selected: string | null;
  edge: ViewEdge | null;
  onGo: (id: string) => void;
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

function EdgeList({
  title,
  edges,
  end,
  index,
  onGo,
}: {
  title: string;
  edges: GEdge[];
  end: "source" | "target";
  index: Index;
  onGo: (id: string) => void;
}) {
  if (edges.length === 0) return null;
  return (
    <section>
      <h3>
        {title} <span className="count">{edges.length}</span>
      </h3>
      <ul>
        {edges.map((e, i) => {
          const other = index.byId.get(e[end]);
          return (
            <li key={i}>
              <button className="link" onClick={() => onGo(e[end])}>
                {other?.id ?? e[end]}
              </button>
              <span className={`badge ${e.confidence}`}>{e.confidence}</span>
              <Where ev={e.evidence} />
            </li>
          );
        })}
      </ul>
    </section>
  );
}

export function Details({ index, selected, edge, onGo }: Props) {
  if (edge) {
    return (
      <aside className="details">
        <h2>
          {edge.source} → {edge.target}
        </h2>
        <p className="muted">
          {edge.edges.length} {edge.kind} {edge.edges.length === 1 ? "edge" : "edges"}
        </p>
        <ul>
          {edge.edges.map((e, i) => (
            <li key={i}>
              <span className="mono">
                {e.source} → {e.target}
              </span>
              <span className={`badge ${e.confidence}`}>{e.confidence}</span>
              <Where ev={e.evidence} />
            </li>
          ))}
        </ul>
      </aside>
    );
  }

  const node = selected ? index.byId.get(selected) : undefined;
  if (!node) {
    const a = index.analysis;
    const calls = a.edges.filter((e) => e.kind === "calls");
    return (
      <aside className="details">
        <h2>{a.repo}</h2>
        <p className="muted mono">commit {a.commit_sha.slice(0, 12)}</p>
        <ul className="stats">
          <li>
            {plural(a.nodes.filter((n) => n.kind === "module").length, "module")} and{" "}
            {plural(a.nodes.filter((n) => n.kind === "package").length, "package")}
          </li>
          <li>{a.nodes.filter((n) => n.kind === "class").length} classes</li>
          <li>{a.nodes.filter((n) => n.kind === "function").length} functions</li>
          <li>
            {calls.filter((e) => e.confidence === "exact").length} exact and{" "}
            {calls.filter((e) => e.confidence === "likely").length} likely calls
          </li>
          <li>{a.unresolved.length} calls left unnamed</li>
        </ul>
        <details className="explain">
          <summary>Why are some calls unnamed?</summary>
          <p>
            The analyzer reads the code without running it, and it only draws a road when it can
            prove which function a call reaches. It leaves a call unnamed rather than guess. Most
            are methods on values whose type is not written down, such as{" "}
            <code>text.split()</code> or <code>response.json()</code>; the rest are calls through a
            variable, a parameter, <code>getattr</code>, or a dict of handlers. Click a building to
            see its own unnamed calls with the source line.
          </p>
        </details>
        <p className="help">
          Each module is a city and each function is a building; taller buildings take part in
          more calls. Roads carry calls between cities, one lane per pair, and all calls to
          outside libraries take the highway on the east side. Click a building to light up
          its calls (blue goes out, orange comes in). Double-click to fly to it. Drag to orbit,
          scroll to zoom, right-drag to pan. Faint roads carry only <i>likely</i> calls.
        </p>
        {a.errors.length > 0 && (
          <section>
            <h3>
              Skipped files <span className="count">{a.errors.length}</span>
            </h3>
            <ul>
              {a.errors.map((e, i) => (
                <li key={i} className="mono small">
                  {e}
                </li>
              ))}
            </ul>
          </section>
        )}
      </aside>
    );
  }

  const outCalls = (index.out.get(node.id) ?? []).filter((e) => e.kind === "calls");
  const inCalls = (index.in.get(node.id) ?? []).filter((e) => e.kind === "calls");
  const outImports = (index.out.get(node.id) ?? []).filter((e) => e.kind === "imports");
  const inImports = (index.in.get(node.id) ?? []).filter((e) => e.kind === "imports");
  const unresolved = index.unresolvedBy.get(node.id) ?? [];
  const kids = index.children.get(node.id) ?? [];
  const crumbs = ancestors(index, node.id).reverse().slice(1);

  return (
    <aside className="details">
      <div className="crumbs">
        {crumbs.map((c) => (
          <button key={c} className="link" onClick={() => onGo(c)}>
            {index.byId.get(c)?.name}
          </button>
        ))}
      </div>
      <h2>{node.name}</h2>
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
      {kids.length > 0 && (
        <section>
          <h3>
            Contains <span className="count">{kids.length}</span>
          </h3>
          <ul className="chips">
            {kids.map((k) => (
              <li key={k}>
                <button className={`chip ${index.byId.get(k)?.kind}`} onClick={() => onGo(k)}>
                  {index.byId.get(k)?.name}
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}
      <EdgeList title="Calls" edges={outCalls} end="target" index={index} onGo={onGo} />
      <EdgeList title="Called by" edges={inCalls} end="source" index={index} onGo={onGo} />
      <EdgeList title="Imports" edges={outImports} end="target" index={index} onGo={onGo} />
      <EdgeList title="Imported by" edges={inImports} end="source" index={index} onGo={onGo} />
      {unresolved.length > 0 && (
        <section>
          <h3>
            Calls it can't name <span className="count">{unresolved.length}</span>
          </h3>
          <ul>
            {unresolved.map((u, i) => (
              <li key={i}>
                <span className="mono">{u.expression}</span>
                <Where ev={u.evidence} />
              </li>
            ))}
          </ul>
        </section>
      )}
    </aside>
  );
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}
