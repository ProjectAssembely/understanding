import cytoscape, { type Core, type ElementDefinition } from "cytoscape";
import elk from "cytoscape-elk";
import { useEffect, useRef } from "react";
import type { View } from "./model";

cytoscape.use(elk);

export const KIND_COLORS: Record<string, string> = {
  package: "#e8eef9",
  module: "#d6e4f7",
  class: "#fde9c9",
  function: "#ffffff",
  external: "#ececec",
};

const STYLE: cytoscape.StylesheetJson = [
  {
    selector: "node",
    style: {
      label: "data(label)",
      "font-size": 11,
      "font-family": "system-ui, sans-serif",
      color: "#1f2933",
      "text-valign": "center",
      "text-halign": "center",
      "text-wrap": "ellipsis",
      "text-max-width": "140px",
      shape: "round-rectangle",
      width: "data(w)",
      height: 26,
      "background-color": "#ffffff",
      "border-width": 1,
      "border-color": "#9aa5b1",
    },
  },
  ...Object.entries(KIND_COLORS).map(([kind, color]) => ({
    selector: `node[kind = "${kind}"]`,
    style: { "background-color": color },
  })),
  { selector: 'node[kind = "external"]', style: { "border-style": "dashed", color: "#52606d" } },
  { selector: "node[?expandable][!expanded]", style: { "border-width": 2, "border-color": "#3e4c59" } },
  {
    selector: ":parent",
    style: {
      "text-valign": "top",
      "text-halign": "center",
      "font-weight": "bold",
      padding: "14px",
      "background-opacity": 0.55,
    },
  },
  { selector: "node:selected", style: { "border-width": 3, "border-color": "#2563eb" } },
  { selector: "node.faded, edge.faded", style: { opacity: 0.15 } },
  {
    selector: "edge",
    style: {
      width: "mapData(count, 1, 20, 1, 5)",
      "line-color": "#7b8794",
      "target-arrow-color": "#7b8794",
      "target-arrow-shape": "triangle",
      "curve-style": "bezier",
      "arrow-scale": 0.8,
    },
  },
  { selector: 'edge[kind = "imports"]', style: { "line-color": "#c3a6e6", "target-arrow-color": "#c3a6e6" } },
  { selector: "edge[?likely]", style: { "line-style": "dashed" } },
  {
    selector: "edge:selected",
    style: { "line-color": "#2563eb", "target-arrow-color": "#2563eb", width: 4 },
  },
];

interface Props {
  view: View;
  selected: string | null;
  /** Bumped when the app wants the camera on a node (search, links in the details panel). */
  focus: { id: string; n: number } | null;
  onSelect: (id: string | null) => void;
  onToggle: (id: string) => void;
}

function zoomTo(c: Core, id: string) {
  const el = c.getElementById(id);
  if (el.empty()) return;
  // Center on the node at a readable zoom; its connections stay highlighted around it.
  c.animate({ zoom: Math.min(Math.max(c.zoom(), 1.0), 1.3), center: { eles: el }, duration: 350 });
}

export function Graph({ view, selected, focus, onSelect, onToggle }: Props) {
  const box = useRef<HTMLDivElement>(null);
  const cy = useRef<Core | null>(null);
  const handlers = useRef({ onSelect, onToggle });
  handlers.current = { onSelect, onToggle };
  const pendingFocus = useRef<string | null>(null);

  useEffect(() => {
    const c = cytoscape({
      container: box.current,
      style: STYLE,
      minZoom: 0.05,
      maxZoom: 3,
    });
    c.on("tap", "node, edge", (ev) => handlers.current.onSelect(ev.target.id()));
    c.on("tap", (ev) => {
      if (ev.target === c) handlers.current.onSelect(null);
    });
    c.on("dbltap", "node", (ev) => {
      if (ev.target.data("expandable")) handlers.current.onToggle(ev.target.id());
    });
    cy.current = c;
    return () => c.destroy();
  }, []);

  useEffect(() => {
    const c = cy.current;
    if (!c) return;
    const elements: ElementDefinition[] = [
      ...view.nodes.map((n) => ({
        group: "nodes" as const,
        data: {
          id: n.id,
          parent: n.parent ?? undefined,
          label: n.expandable && !n.expanded ? `${n.label}  +${n.descendants}` : n.label,
          w: Math.min(160, 18 + 6.4 * (n.label.length + (n.expandable && !n.expanded ? 5 : 0))),
          kind: n.kind,
          expandable: n.expandable,
          expanded: n.expanded,
        },
      })),
      ...view.edges.map((e) => ({
        group: "edges" as const,
        data: {
          id: e.id,
          source: e.source,
          target: e.target,
          kind: e.kind,
          count: e.edges.length,
          likely: e.allLikely,
        },
      })),
    ];
    c.batch(() => {
      c.elements().remove();
      c.add(elements);
    });
    c.layout({
      name: "elk",
      fit: true,
      stop: () => {
        if (pendingFocus.current) zoomTo(c, pendingFocus.current);
        pendingFocus.current = null;
      },
      padding: 30,
      nodeDimensionsIncludeLabels: true,
      elk: {
        algorithm: "layered",
        "elk.direction": "RIGHT",
        "elk.hierarchyHandling": "INCLUDE_CHILDREN",
        "elk.layered.spacing.nodeNodeBetweenLayers": 40,
        "elk.spacing.nodeNode": 18,
      },
    } as cytoscape.LayoutOptions).run();
  }, [view]);

  useEffect(() => {
    const c = cy.current;
    if (!c) return;
    c.elements().unselect().removeClass("faded");
    if (!selected) return;
    const el = c.getElementById(selected);
    if (el.empty()) return;
    el.select();
    if (el.isNode()) {
      const keep = el.closedNeighborhood().union(el.ancestors()).union(el.descendants());
      c.elements().not(keep.union(keep.ancestors())).addClass("faded");
    }
  }, [selected, view]);

  useEffect(() => {
    const c = cy.current;
    if (!c || !focus) return;
    pendingFocus.current = focus.id; // applied when the layout for this view finishes
    zoomTo(c, focus.id);
  }, [focus]);

  return <div className="graph" ref={box} />;
}
