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
  trace?: Trace;
  /** What the repo says it is for (manifest description, README opening). */
  about?: { description?: string; readme?: string; readme_path?: string };
  /** Packages the repo depends on, read from its manifests. */
  dependencies?: { ecosystem: string; name: string; spec: string; path: string; line: number; dev: boolean }[];
  unresolved: Unresolved[];
  errors: string[];
  /** Text of each analysed file, by path (older analyses have none). */
  sources?: Record<string, string>;
  /** Plain-language explanations by node id, from `understanding explain` (opt-in). */
  explanations?: Record<string, Explanation>;
  /** The impact of a change, from `understanding impact` (opt-in). */
  impact?: Impact;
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

/** One recorded call into the repo's own code. */
export interface TraceCall {
  /** The map node it ran in, when the analysis has it. */
  node: string | null;
  file: string;
  name: string;
  /** Index of the call that made this one. */
  parent: number | null;
  /** Start, after the program started, and duration, both in microseconds. */
  t: number;
  dt: number | null;
  args: string;
  result?: string;
  yielded?: string;
  error?: string;
  /** Still running when the program stopped. */
  open?: boolean;
}

/** A recorded run, from `understanding record`. */
export interface Trace {
  command: string[];
  outcome: string;
  duration_us: number;
  dropped: number;
  unnamed: number;
  calls: TraceCall[];
}

/** What a diff changes and what depends on it, from `understanding impact`. */
export interface Impact {
  source: { pr?: string; title?: string; url?: string; git?: string; diff?: string; base?: string; head?: string };
  files: { path: string; old_path: string; status: string; added: number; removed: number; analysed: boolean }[];
  /** Innermost function, class or module around each changed line, with the changed lines. */
  changed: { node: string; path: string; lines: [number, number][]; status: string }[];
  /** Places that call a changed place, directly (distance 1) or through others. */
  affected: { node: string; distance: number; via: string }[];
  entry_points: { node: string; kind: string; detail: string }[];
  effects: { node: string; category: string }[];
  /** Indexes into the analysis's findings: those on lines the diff touches. */
  findings?: number[];
}
