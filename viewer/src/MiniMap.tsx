// Neighbourhood mini-map: resting on a building shows a small map of who calls it (left) and
// what it calls (right), so you can see how a part talks to the parts around it at a glance.
import type { Index } from "./model";
import { themeFor, type ThemeName } from "./theme";
import { currentLook } from "./looks";

const MAX = 5;
const W = 300;
const ROW = 24;
const BOX_W = 92;

export interface Neighbours {
  callers: string[];
  callees: string[];
  moreCallers: number;
  moreCallees: number;
}

/** The distinct places that call a node and that it calls (outside libraries included). */
export function neighbours(index: Index, id: string): Neighbours {
  const callers = [...new Set((index.in.get(id) ?? []).filter((e) => e.kind === "calls" && e.source !== id).map((e) => e.source))];
  const callees = [...new Set((index.out.get(id) ?? []).filter((e) => e.kind === "calls" && e.target !== id).map((e) => e.target))];
  return {
    callers: callers.slice(0, MAX),
    callees: callees.slice(0, MAX),
    moreCallers: Math.max(0, callers.length - MAX),
    moreCallees: Math.max(0, callees.length - MAX),
  };
}

const short = (s: string, n = 13) => (s.length > n ? s.slice(0, n - 1) + "…" : s);

/** The hover card: a small neighbour map beside the pointer. */
export function MiniMap({ index, id, x, y, theme }: { index: Index; id: string; x: number; y: number; theme: ThemeName }) {
  const node = index.byId.get(id);
  if (!node) return null;
  const parent = node.parent ? index.byId.get(node.parent) : undefined;
  const nb = neighbours(index, id);
  const rows = Math.max(1, nb.callers.length + (nb.moreCallers ? 1 : 0), nb.callees.length + (nb.moreCallees ? 1 : 0));
  const H = rows * ROW + 30;
  // keep the card on screen, beside the pointer
  const left = Math.min(x + 18, window.innerWidth - W - 16);
  const top = Math.min(y + 18, window.innerHeight - H - 40);
  return (
    <div className="minimap" style={{ left, top }} role="tooltip" aria-label={`${node.name} and its neighbours`}>
      <div className="mm-head">
        <b>{node.name}</b>
        {parent && parent.kind !== "repo" && <span> in {parent.name}</span>}
      </div>
      <NeighbourMap index={index} id={id} theme={theme} />
    </div>
  );
}

/** The neighbour map itself: callers on the left, what it calls on the right. With `onGo`, each
 *  box is a link to that place (used in the side panel). */
export function NeighbourMap({ index, id, theme, onGo }: { index: Index; id: string; theme: ThemeName; onGo?: (id: string) => void }) {
  const node = index.byId.get(id);
  if (!node) return null;
  const T = themeFor(theme, currentLook());
  const nb = neighbours(index, id);
  const rows = Math.max(1, nb.callers.length + (nb.moreCallers ? 1 : 0), nb.callees.length + (nb.moreCallees ? 1 : 0));
  const H = rows * ROW + 30;
  const cy = 18 + (rows * ROW) / 2;
  const label = (nid: string) => {
    const n = index.byId.get(nid);
    return short(n ? (n.kind === "external" ? nid.replace(/^ext:/, "") : n.name) : nid);
  };
  const column = (ids: string[], more: number, side: "in" | "out") => {
    const n = ids.length + (more ? 1 : 0);
    const top = cy - (n * ROW) / 2;
    const bx = side === "in" ? 4 : W - BOX_W - 4;
    const colour = side === "in" ? T.in : T.out;
    return (
      <g>
        {ids.map((nid, i) => {
          const by = top + i * ROW + ROW / 2;
          const ext = index.byId.get(nid)?.kind === "external";
          const [x1, x2] = side === "in" ? [bx + BOX_W, W / 2 - 46] : [W / 2 + 46, bx];
          return (
            <g key={nid} className={onGo ? "mm-link" : undefined} onClick={onGo ? () => onGo(nid) : undefined}>
              {onGo && <title>Go to {index.byId.get(nid)?.name ?? nid}</title>}
              <path d={`M${x1},${by} C${(x1 + x2) / 2},${by} ${(x1 + x2) / 2},${cy} ${x2},${cy}`} fill="none" stroke={colour} strokeWidth={1.4} opacity={0.75} markerEnd={`url(#mm-${side}${onGo ? "-p" : ""})`} />
              <rect x={bx} y={by - 9} width={BOX_W} height={18} rx={4} fill={ext ? "none" : colour} fillOpacity={ext ? 0 : 0.16} stroke={colour} strokeOpacity={0.55} strokeDasharray={ext ? "3 2" : undefined} />
              <text x={bx + BOX_W / 2} y={by + 4} textAnchor="middle">{label(nid)}</text>
            </g>
          );
        })}
        {more > 0 && (
          <text x={bx + BOX_W / 2} y={top + ids.length * ROW + ROW / 2 + 4} textAnchor="middle" className="mm-more">
            +{more} more
          </text>
        )}
      </g>
    );
  };
  return (
    <div className="mm-body">
      <svg width="100%" style={{ maxWidth: W }} viewBox={`0 0 ${W} ${H}`}>
        <defs>
          <marker id={`mm-in${onGo ? "-p" : ""}`} viewBox="0 0 8 8" refX="7" refY="4" markerWidth="6" markerHeight="6" orient="auto">
            <path d="M0,0 L8,4 L0,8 z" fill={T.in} />
          </marker>
          <marker id={`mm-out${onGo ? "-p" : ""}`} viewBox="0 0 8 8" refX="7" refY="4" markerWidth="6" markerHeight="6" orient="auto">
            <path d="M0,0 L8,4 L0,8 z" fill={T.out} />
          </marker>
        </defs>
        {column(nb.callers, nb.moreCallers, "in")}
        {column(nb.callees, nb.moreCallees, "out")}
        <rect x={W / 2 - 46} y={cy - 12} width={92} height={24} rx={5} fill={T.self} fillOpacity={0.9} />
        <text x={W / 2} y={cy + 4} textAnchor="middle" className="mm-self">{short(node.name, 12)}</text>
        {!nb.callers.length && <text x={4 + BOX_W / 2} y={cy + 4} textAnchor="middle" className="mm-more">no callers found</text>}
        {!nb.callees.length && <text x={W - 4 - BOX_W / 2} y={cy + 4} textAnchor="middle" className="mm-more">calls nothing</text>}
      </svg>
      <div className="mm-foot">
        <span style={{ color: T.in }}>●</span> calls it · <span style={{ color: T.out }}>●</span> it calls
      </div>
    </div>
  );
}
