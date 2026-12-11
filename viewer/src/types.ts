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
  effects: Effect[];
  findings: Finding[];
  entry_points?: EntryPoint[];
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

export type Severity = "low" | "medium" | "high";

/** Something the analyzer flagged: a security concern (red on the map) or a likely bug (orange). */
export interface Finding {
  rule_id: string;
  severity: Severity;
  message: string;
  evidence: Evidence[];
  kind: "security" | "bug";
  node: string | null;
}

/** Something a piece of code does to the world outside it. */
export interface Effect {
  node: string;
  category: string;
  detail: string;
  evidence: Evidence;
  direction?: string;
  api?: string;
}

export interface EntryPoint {
  node: string;
  kind: string;
  detail: string;
  evidence: Evidence;
}
