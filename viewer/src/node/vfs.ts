// The files a program sees in the browser sandbox: the repo's text files under /repo, the
// packages installed under /repo/node_modules, and whatever the program writes while it runs.
// All in memory: nothing here touches the reader's computer, and it is gone when the run ends.

import pathMod from "path-browserify";

export const path = pathMod.posix ?? pathMod;

export class FsError extends Error {
  code: string;
  errno: number;
  syscall: string;
  path: string;
  constructor(code: string, syscall: string, p: string) {
    const what: Record<string, [string, number]> = {
      ENOENT: ["no such file or directory", -2],
      EISDIR: ["illegal operation on a directory", -21],
      ENOTDIR: ["not a directory", -20],
      EEXIST: ["file already exists", -17],
      ENOTEMPTY: ["directory not empty", -39],
      EBADF: ["bad file descriptor", -9],
    };
    const [text, errno] = what[code] ?? ["error", -1];
    super(`${code}: ${text}, ${syscall} '${p}'`);
    this.code = code;
    this.errno = errno;
    this.syscall = syscall;
    this.path = p;
  }
}

export class Vfs {
  files = new Map<string, string | Uint8Array>();
  dirs = new Set<string>(["/"]);
  times = new Map<string, number>();
  /** "/repo/node_modules/x" -> "/repo/packages/x" */
  links = new Map<string, string>();
  cwd = "/repo";

  constructor(files?: Iterable<[string, string]>) {
    for (const [p, t] of files ?? []) this.write(p, t);
    this.mkdir("/tmp");
    this.mkdir("/home/sandbox");
  }

  /** An absolute, normalized path, with workspace links followed. */
  abs(p: string): string {
    let out = path.resolve(this.cwd, String(p));
    for (const [from, to] of this.links) {
      if (out === from || out.startsWith(from + "/")) out = to + out.slice(from.length);
    }
    return out;
  }

  mkdir(p: string) {
    for (let d = this.abs(p); !this.dirs.has(d); d = path.dirname(d)) this.dirs.add(d);
  }

  write(p: string, data: string | Uint8Array) {
    const a = this.abs(p);
    this.mkdir(path.dirname(a));
    this.files.set(a, data);
    this.times.set(a, Date.now());
  }

  isFile(p: string) {
    return this.files.has(this.abs(p));
  }

  isDir(p: string) {
    return this.dirs.has(this.abs(p));
  }

  read(p: string, syscall = "open"): string | Uint8Array {
    const a = this.abs(p);
    const got = this.files.get(a);
    if (got === undefined) throw new FsError(this.dirs.has(a) ? "EISDIR" : "ENOENT", syscall === "open" && this.dirs.has(a) ? "read" : syscall, a);
    return got;
  }

  readText(p: string): string {
    const got = this.read(p);
    return typeof got === "string" ? got : new TextDecoder().decode(got);
  }

  list(p: string): string[] {
    const a = this.abs(p);
    if (!this.dirs.has(a)) throw new FsError(this.files.has(a) ? "ENOTDIR" : "ENOENT", "scandir", a);
    const pre = a === "/" ? "/" : a + "/";
    const names = new Set<string>();
    for (const k of [...this.files.keys(), ...this.dirs]) {
      if (k.startsWith(pre) && k !== a) names.add(k.slice(pre.length).split("/")[0]);
    }
    return [...names].sort();
  }

  remove(p: string, recursive = false) {
    const a = this.abs(p);
    if (this.files.delete(a)) return;
    if (!this.dirs.has(a)) throw new FsError("ENOENT", "rm", a);
    if (!recursive && this.list(a).length) throw new FsError("ENOTEMPTY", "rmdir", a);
    const pre = a + "/";
    for (const k of [...this.files.keys()]) if (k.startsWith(pre)) this.files.delete(k);
    for (const k of [...this.dirs]) if (k === a || k.startsWith(pre)) this.dirs.delete(k);
  }

  size(p: string): number {
    const got = this.files.get(this.abs(p));
    if (got === undefined) return 0;
    return typeof got === "string" ? new TextEncoder().encode(got).length : got.length;
  }
}
