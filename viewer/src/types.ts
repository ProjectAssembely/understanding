// Mirrors src/understanding/schema.py (schema version 0).

export type NodeKind = "repo" | "package" | "module" | "class" | "function" | "external";
export type EdgeKind = "defines" | "imports" | "calls" | "reads" | "writes" | "network";
export type Confidence = "exact" | "likely" | "unknown";

export interface Evidence {
  path: string;
  line: number;
  snippet: string;
  commit_sha: string;
}

export interface GNode {
  id: string;
  kind: NodeKind;
  name: string;
  path: string | null;
  line_start: number | null;
  line_end: number | null;
  parent: string | null;
  language: string | null;
  doc?: string | null;
}

export interface GEdge {
  source: string;
  target: string;
  kind: EdgeKind;
  confidence: Confidence;
  evidence: Evidence;
}

export interface Unresolved {
  source: string;
  expression: string;
  evidence: Evidence;
}

export interface Analysis {
  repo: string;
  commit_sha: string;
  nodes: GNode[];
  edges: GEdge[];
  effects: unknown[];
  findings: unknown[];
  unresolved: Unresolved[];
  errors: string[];
  /** Text of each analysed file, by path (older analyses have none). */
  sources?: Record<string, string>;
  /** Plain-language explanations by node id, from `understanding explain` (opt-in). */
  explanations?: Record<string, Explanation>;
  schema_version: string;
}

/** One explanation; its fields depend on the layer (see SCHEMAS in explain.py). */
export interface Explanation {
  level: "function" | "class" | "module" | "system";
  model: string;
  summary: string;
  [field: string]: string | string[];
}
