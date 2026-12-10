// Pure graph logic for the viewer: which nodes are visible at the current zoom level and
// how real edges are lifted onto them. No DOM here, so it is unit-tested directly.

import type { Analysis, EdgeKind, GEdge, GNode, Unresolved } from "./types";

export const REPO = "repo";

export interface Index {
  analysis: Analysis;
  byId: Map<string, GNode>;
  children: Map<string, string[]>;
  out: Map<string, GEdge[]>;
  in: Map<string, GEdge[]>;
  unresolvedBy: Map<string, Unresolved[]>;
  /** Number of descendants of each node, for sizing and labels. */
  size: Map<string, number>;
}

function push<K, V>(m: Map<K, V[]>, k: K, v: V) {
  const list = m.get(k);
  if (list) list.push(v);
  else m.set(k, [v]);
}

export function buildIndex(analysis: Analysis): Index {
  const byId = new Map(analysis.nodes.map((n) => [n.id, n]));
  const children = new Map<string, string[]>();
  for (const n of analysis.nodes) {
    if (n.parent) push(children, n.parent, n.id);
  }
  for (const list of children.values()) {
    list.sort((a, b) => (byId.get(a)!.name < byId.get(b)!.name ? -1 : 1));
  }
  const out = new Map<string, GEdge[]>();
  const inn = new Map<string, GEdge[]>();
  for (const e of analysis.edges) {
    push(out, e.source, e);
    push(inn, e.target, e);
  }
  const unresolvedBy = new Map<string, Unresolved[]>();
  for (const u of analysis.unresolved) push(unresolvedBy, u.source, u);

  const size = new Map<string, number>();
  const count = (id: string): number => {
    const kids = children.get(id) ?? [];
    const total = kids.reduce((s, k) => s + 1 + count(k), 0);
    size.set(id, total);
    return total;
  };
  for (const n of analysis.nodes) if (!n.parent) count(n.id);

  return { analysis, byId, children, out, in: inn, unresolvedBy, size };
}

export function ancestors(index: Index, id: string): string[] {
  const chain: string[] = [];
  let cur = index.byId.get(id)?.parent ?? null;
  while (cur) {
    chain.push(cur);
    cur = index.byId.get(cur)?.parent ?? null;
  }
  return chain;
}

export interface ViewOptions {
  expanded: ReadonlySet<string>;
  edgeKinds: ReadonlySet<EdgeKind>;
  showExternal: boolean;
}

export interface ViewNode {
  id: string;
  label: string;
  kind: GNode["kind"];
  parent: string | null; // visible compound parent
  expandable: boolean;
  expanded: boolean;
  descendants: number;
}

export interface ViewEdge {
  id: string;
  source: string;
  target: string;
  kind: EdgeKind;
  edges: GEdge[]; // the real edges this one stands for
  allLikely: boolean;
}

export interface View {
  nodes: ViewNode[];
  edges: ViewEdge[];
}

/**
 * Visible nodes: every top-level node (child of the repo, or a top-level external), plus the
 * children of every expanded visible node. Each real edge is drawn between the nearest
 * visible ancestors of its ends; edges inside one visible node, or between a node and its
 * own container, are dropped.
 */
export function computeView(index: Index, opts: ViewOptions): View {
  const visible = new Map<string, ViewNode>();

  const add = (id: string, parent: string | null) => {
    const n = index.byId.get(id)!;
    if (n.kind === "external" && !opts.showExternal) return;
    const kids = index.children.get(id) ?? [];
    const expanded = kids.length > 0 && opts.expanded.has(id);
    visible.set(id, {
      id,
      label: n.kind === "external" ? n.name : shortName(n),
      kind: n.kind,
      parent,
      expandable: kids.length > 0,
      expanded,
      descendants: index.size.get(id) ?? 0,
    });
    if (expanded) for (const k of kids) add(k, id);
  };

  for (const k of index.children.get(REPO) ?? []) add(k, null);
  for (const n of index.analysis.nodes) {
    if (n.kind === "external" && !n.parent) add(n.id, null);
  }

  const lift = (id: string): string | null => {
    if (visible.has(id)) return id;
    for (const a of ancestors(index, id)) if (visible.has(a)) return a;
    return null;
  };
  const isAncestor = (a: string, b: string) => ancestors(index, b).includes(a);

  const grouped = new Map<string, ViewEdge>();
  for (const e of index.analysis.edges) {
    if (!opts.edgeKinds.has(e.kind)) continue;
    const s = lift(e.source);
    const t = lift(e.target);
    if (!s || !t || s === t || isAncestor(s, t) || isAncestor(t, s)) continue;
    const key = `${e.kind}|${s}|${t}`;
    const g = grouped.get(key);
    if (g) {
      g.edges.push(e);
      g.allLikely = g.allLikely && e.confidence !== "exact";
    } else {
      grouped.set(key, {
        id: key,
        source: s,
        target: t,
        kind: e.kind,
        edges: [e],
        allLikely: e.confidence !== "exact",
      });
    }
  }
  return { nodes: [...visible.values()], edges: [...grouped.values()] };
}

/** The last part of a dotted or qualified name: "pkg.mod" -> "mod", "pkg.mod:A.f" -> "f". */
export function shortName(n: GNode): string {
  if (n.kind === "repo") return n.name;
  const qual = n.id.includes(":") ? n.id.split(":")[1] : n.id;
  const parts = qual.split(".");
  return parts[parts.length - 1];
}

/** Expanded set that reveals `id`: all its ancestors expanded. */
export function reveal(index: Index, expanded: ReadonlySet<string>, id: string): Set<string> {
  const next = new Set(expanded);
  for (const a of ancestors(index, id)) next.add(a);
  return next;
}

export function search(index: Index, query: string, limit = 12): GNode[] {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const scored: [number, GNode][] = [];
  for (const n of index.analysis.nodes) {
    if (n.kind === "repo") continue;
    const name = n.name.toLowerCase();
    const id = n.id.toLowerCase();
    let score = -1;
    if (name === q) score = 0;
    else if (name.startsWith(q)) score = 1;
    else if (id.includes(q)) score = 2;
    if (score >= 0) scored.push([score * 1000 + id.length, n]);
  }
  scored.sort((a, b) => a[0] - b[0]);
  return scored.slice(0, limit).map(([, n]) => n);
}
