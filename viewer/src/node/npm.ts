// Installs a JavaScript repo's packages for a run in the browser sandbox: straight from the npm
// registry, in the page, before the program starts. Nothing from a package runs while it is
// installed (npm's install scripts never run here). Each download is checked against the
// lockfile's or the registry's integrity hash. Only the text files a program can load (code and
// JSON) are kept, in memory, at the paths npm would give them under node_modules/.

import semver from "semver";

export const REGISTRY = "https://registry.npmjs.org";

/** The part of fetch this needs; the worker passes its own fetch, kept before the lockdown. */
export type Fetcher = (
  url: string,
  init?: { headers?: Record<string, string> },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown>; arrayBuffer(): Promise<ArrayBuffer> }>;

export interface InstallOptions {
  registry?: string;
  /** Stop after this many packages, or this many downloaded bytes. */
  maxPackages?: number;
  maxBytes?: number;
  status?: (text: string) => void;
}

export interface Installed {
  /** "/repo/node_modules/x/index.js" -> text */
  files: Map<string, string>;
  /** "/repo/node_modules/x" -> "/repo/packages/x", for workspace packages the lockfile links */
  links: Map<string, string>;
  count: number;
  failed: { name: string; why: string }[];
}

interface Want {
  /** where it goes, relative to the repo: "node_modules/a/node_modules/b" */
  at: string;
  name: string;
  version: string;
  tarball: string;
  integrity?: string;
  optional: boolean;
}

type Json = { [k: string]: unknown };
const isObj = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
const strings = (v: unknown): Record<string, string> =>
  isObj(v) ? Object.fromEntries(Object.entries(v).filter((e): e is [string, string] => typeof e[1] === "string")) : {};

/** A file a program can load: code or JSON (no type declarations, maps, docs or binaries). */
export function keepFile(path: string): boolean {
  if (/\.d\.[cm]?ts$|\.map$/.test(path)) return false;
  return /\.(c|m)?js$|\.json$|\.(c|m)?ts$|\.jsx$|\.tsx$/.test(path);
}

const nameAt = (at: string) => at.slice(at.lastIndexOf("node_modules/") + "node_modules/".length);

/** A package that only runs on some systems (a native binary for one platform). */
const platformOnly = (e: Json) => Array.isArray(e.os) || Array.isArray(e.cpu);

/** What to install, from package-lock.json (v2/v3 "packages", or v1 "dependencies"). */
export function fromLock(lock: unknown, registry = REGISTRY): { wants: Want[]; links: Map<string, string> } {
  const wants: Want[] = [];
  const links = new Map<string, string>();
  if (!isObj(lock)) return { wants, links };
  if (isObj(lock.packages)) {
    for (const [at, e] of Object.entries(lock.packages)) {
      if (!at.startsWith("node_modules/") && !at.includes("/node_modules/")) continue;
      if (!isObj(e) || e.dev === true || e.extraneous === true || platformOnly(e)) continue;
      const name = typeof e.name === "string" ? e.name : nameAt(at);
      if (e.link === true) {
        if (typeof e.resolved === "string" && !/^[a-z]+:/.test(e.resolved)) links.set(at, e.resolved);
        continue;
      }
      if (typeof e.version !== "string") continue;
      wants.push({
        at,
        name,
        version: e.version,
        tarball: tarballOf(e.resolved, name, e.version, registry),
        integrity: typeof e.integrity === "string" ? e.integrity : undefined,
        optional: e.optional === true || e.devOptional === true,
      });
    }
    return { wants, links };
  }
  // lockfile v1: a nested tree
  const walk = (deps: unknown, base: string) => {
    if (!isObj(deps)) return;
    for (const [name, e] of Object.entries(deps)) {
      if (!isObj(e) || e.dev === true || typeof e.version !== "string") continue;
      const at = `${base}node_modules/${name}`;
      if (!/^[a-z]+:/.test(e.version) || e.version.startsWith("npm:")) {
        const version = e.version.startsWith("npm:") ? e.version.slice(e.version.lastIndexOf("@") + 1) : e.version;
        wants.push({ at, name, version, tarball: tarballOf(e.resolved, name, version, registry), integrity: typeof e.integrity === "string" ? e.integrity : undefined, optional: e.optional === true });
      }
      walk(e.dependencies, `${at}/`);
    }
  };
  walk(lock.dependencies, "");
  return { wants, links };
}

function tarballOf(resolved: unknown, name: string, version: string, registry: string): string {
  // only the public registry: a lockfile pointing elsewhere (a git URL, a private server) is not followed
  if (typeof resolved === "string" && resolved.startsWith(registry + "/")) return resolved;
  const base = name.startsWith("@") ? name.split("/")[1] : name;
  return `${registry}/${name}/-/${base}-${version}.tgz`;
}

/** The package names and version ranges the program needs at run time (not its dev tools). */
export function runtimeDeps(pkg: unknown): Record<string, string> {
  if (!isObj(pkg)) return {};
  return { ...strings(pkg.optionalDependencies), ...strings(pkg.peerDependencies), ...strings(pkg.dependencies) };
}

interface Packument {
  versions: Record<string, { dependencies?: unknown; optionalDependencies?: unknown; peerDependencies?: unknown; peerDependenciesMeta?: unknown; os?: unknown; cpu?: unknown; dist?: { tarball?: string; integrity?: string } }>;
  "dist-tags"?: Record<string, string>;
}

/** What to install without a lockfile: the newest version each range allows, placed the way npm
 *  would (at the top when it can be, nested under the package that needs it when not). */
export async function resolveTree(
  deps: Record<string, string>,
  fetcher: Fetcher,
  opts: InstallOptions = {},
): Promise<{ wants: Want[]; failed: { name: string; why: string }[] }> {
  const registry = opts.registry ?? REGISTRY;
  const max = opts.maxPackages ?? 600;
  const docs = new Map<string, Promise<Packument | null>>();
  const doc = (name: string) => {
    let p = docs.get(name);
    if (!p) {
      p = fetcher(`${registry}/${name.replace("/", "%2f")}`, { headers: { Accept: "application/vnd.npm.install-v1+json" } })
        .then(async (r) => (r.ok ? ((await r.json()) as Packument) : null))
        .catch(() => null);
      docs.set(name, p);
    }
    return p;
  };
  const placed = new Map<string, string>(); // at -> version
  const wants: Want[] = [];
  const failed: { name: string; why: string }[] = [];
  // breadth first, like npm: [name, range, where the one who needs it sits, optional]
  let queue: [string, string, string, boolean][] = Object.entries(deps).map(([n, r]) => [n, r, "", false]);
  while (queue.length && wants.length < max) {
    // fetch this level's documents together
    await Promise.all(queue.map(([n, r]) => (aliasOf(r) ? doc(aliasOf(r)![0]) : doc(n))));
    const next: typeof queue = [];
    for (const [name, rawRange, parent, optional] of queue) {
      const alias = aliasOf(rawRange);
      const real = alias ? alias[0] : name;
      const range = alias ? alias[1] : rawRange;
      // already there, where the parent would find it
      const seen = findUp(placed, parent, name);
      if (seen && semver.satisfies(seen, range, { loose: true })) continue;
      const d = await doc(real);
      if (!d) {
        if (!optional) failed.push({ name, why: "not found on the npm registry" });
        continue;
      }
      const version = pick(d, range);
      if (!version) {
        if (!optional) failed.push({ name, why: /^(git|https?|file|link|github):|\//.test(range) ? `comes from ${range}, not the registry` : `no version matches ${range}` });
        continue;
      }
      const meta = d.versions[version];
      if (Array.isArray(meta.os) || Array.isArray(meta.cpu)) continue; // a binary for one platform
      const top = `node_modules/${name}`;
      const at = !placed.has(top) ? top : `${parent ? parent + "/" : ""}node_modules/${name}`;
      if (placed.has(at)) continue;
      placed.set(at, version);
      wants.push({ at, name: real, version, tarball: meta.dist?.tarball ?? tarballOf(null, real, version, registry), integrity: meta.dist?.integrity, optional });
      const peersOptional = isObj(meta.peerDependenciesMeta) ? meta.peerDependenciesMeta : {};
      for (const [n, r] of Object.entries(strings(meta.dependencies))) next.push([n, r, at, false]);
      for (const [n, r] of Object.entries(strings(meta.optionalDependencies))) next.push([n, r, at, true]);
      for (const [n, r] of Object.entries(strings(meta.peerDependencies)))
        next.push([n, r, at, isObj(peersOptional[n]) && (peersOptional[n] as Json).optional === true]);
    }
    queue = next;
  }
  return { wants, failed };
}

/** "npm:real@range" aliases */
function aliasOf(range: string): [string, string] | null {
  const m = /^npm:((?:@[^/]+\/)?[^@]+)(?:@(.*))?$/.exec(range);
  return m ? [m[1], m[2] || "*"] : null;
}

function pick(d: Packument, range: string): string | null {
  const tag = d["dist-tags"]?.[range];
  if (tag && d.versions[tag]) return tag;
  const latest = d["dist-tags"]?.latest;
  // npm prefers the latest tag when it fits
  if (latest && d.versions[latest] && semver.satisfies(latest, range || "*", { loose: true })) return latest;
  return semver.maxSatisfying(Object.keys(d.versions), range || "*", { loose: true });
}

/** The version a package at PARENT would load for NAME, looking up the node_modules folders. */
function findUp(placed: Map<string, string>, parent: string, name: string): string | undefined {
  let dir = parent;
  for (;;) {
    const v = placed.get(`${dir ? dir + "/" : ""}node_modules/${name}`);
    if (v) return v;
    if (!dir) return undefined;
    const cut = dir.lastIndexOf("/node_modules/");
    dir = cut < 0 ? "" : dir.slice(0, cut);
  }
}

// ---- downloading ----------------------------------------------------------------------------

/** Does BYTES match an SRI integrity string ("sha512-<base64>", maybe several)? */
export async function matches(bytes: ArrayBuffer, integrity: string): Promise<boolean> {
  const algos: Record<string, string> = { sha512: "SHA-512", sha384: "SHA-384", sha256: "SHA-256", sha1: "SHA-1" };
  for (const part of integrity.trim().split(/\s+/)) {
    const [algo, want] = [part.slice(0, part.indexOf("-")), part.slice(part.indexOf("-") + 1)];
    if (!algos[algo]) continue;
    const got = new Uint8Array(await crypto.subtle.digest(algos[algo], bytes));
    let bin = "";
    for (const b of got) bin += String.fromCharCode(b);
    if (btoa(bin) === want) return true;
  }
  return false;
}

/** The files of a .tgz package: path inside the package (its top folder cut off) -> bytes. */
export async function untgz(gz: ArrayBuffer): Promise<Map<string, Uint8Array>> {
  const stream = new Blob([gz]).stream().pipeThrough(new DecompressionStream("gzip"));
  const tar = new Uint8Array(await new Response(stream).arrayBuffer());
  return untar(tar);
}

const text = new TextDecoder();
const field = (b: Uint8Array, at: number, n: number) => {
  const s = b.subarray(at, at + n);
  const end = s.indexOf(0);
  return text.decode(end < 0 ? s : s.subarray(0, end));
};

export function untar(tar: Uint8Array): Map<string, Uint8Array> {
  const out = new Map<string, Uint8Array>();
  let pos = 0;
  let longName: string | null = null;
  while (pos + 512 <= tar.length) {
    const h = tar.subarray(pos, pos + 512);
    if (h.every((b) => b === 0)) break;
    let name = field(h, 0, 100);
    const size = parseInt(field(h, 124, 12).trim() || "0", 8);
    const type = String.fromCharCode(h[156] || 48);
    const prefix = field(h, 257, 6).startsWith("ustar") ? field(h, 345, 155) : "";
    if (prefix) name = `${prefix}/${name}`;
    const body = tar.subarray(pos + 512, pos + 512 + size);
    pos += 512 + Math.ceil(size / 512) * 512;
    if (type === "x") {
      const m = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(text.decode(body));
      if (m) longName = m[1];
      continue;
    }
    if (type === "L") {
      longName = field(body, 0, body.length);
      continue;
    }
    if (type === "g") continue;
    if (longName !== null) {
      name = longName;
      longName = null;
    }
    if (type !== "0" && type !== "\0" && type !== "7") continue; // folders, links
    const inner = name.replace(/^[^/]*\//, "");
    if (!inner || inner.split("/").some((p) => p === ".." || p === "")) continue;
    out.set(inner, body);
  }
  return out;
}

/** Download and unpack every package, a few at a time. */
export async function install(
  pkg: unknown,
  lock: unknown,
  fetcher: Fetcher,
  opts: InstallOptions = {},
): Promise<Installed> {
  const registry = opts.registry ?? REGISTRY;
  const maxBytes = opts.maxBytes ?? 80 * 1024 * 1024;
  const files = new Map<string, string>();
  let wants: Want[];
  let failed: { name: string; why: string }[] = [];
  let links = new Map<string, string>();
  const locked = fromLock(lock, registry);
  if (locked.wants.length || locked.links.size) {
    ({ wants, links } = locked);
  } else {
    const deps = runtimeDeps(pkg);
    if (!Object.keys(deps).length) return { files, links, count: 0, failed };
    opts.status?.(`finding ${Object.keys(deps).length} package${Object.keys(deps).length === 1 ? "" : "s"} on npm`);
    ({ wants, failed } = await resolveTree(deps, fetcher, opts));
  }
  wants = wants.slice(0, opts.maxPackages ?? 600);
  if (!wants.length) return { files, links, count: 0, failed };
  opts.status?.(`installing ${wants.length} package${wants.length === 1 ? "" : "s"} from npm (no install scripts run)`);
  let bytes = 0;
  let count = 0;
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const one = async (w: Want) => {
    if (bytes > maxBytes) {
      if (!w.optional) failed.push({ name: w.name, why: "past the download limit" });
      return;
    }
    try {
      const r = await fetcher(w.tarball);
      if (!r.ok) throw new Error(`download failed (${r.status})`);
      const gz = await r.arrayBuffer();
      bytes += gz.byteLength;
      if (w.integrity && !(await matches(gz, w.integrity))) throw new Error("download does not match its integrity hash");
      for (const [path, body] of await untgz(gz)) {
        if (!keepFile(path)) continue;
        try {
          files.set(`/repo/${w.at}/${path}`, decoder.decode(body));
        } catch {
          /* not text */
        }
      }
      count++;
    } catch (e) {
      if (!w.optional) failed.push({ name: w.name, why: String((e as Error).message ?? e) });
    }
  };
  const queue = [...wants];
  await Promise.all(
    Array.from({ length: 6 }, async () => {
      for (let w = queue.shift(); w; w = queue.shift()) await one(w);
    }),
  );
  const repoLinks = new Map([...links].map(([at, to]) => [`/repo/${at}`, `/repo/${to}`]));
  return { files, links: repoLinks, count, failed };
}
