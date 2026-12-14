import { describe, expect, it } from "vitest";
import { fromLock, install, matches, resolveTree, untar, type Fetcher } from "./npm";

/** A .tar holding FILES under package/. */
function tar(files: Record<string, string>): Uint8Array {
  const parts: Uint8Array[] = [];
  const enc = new TextEncoder();
  for (const [name, text] of Object.entries(files)) {
    const body = enc.encode(text);
    const h = new Uint8Array(512);
    h.set(enc.encode(`package/${name}`), 0);
    h.set(enc.encode(body.length.toString(8).padStart(11, "0")), 124);
    h[156] = "0".charCodeAt(0);
    h.set(enc.encode("ustar"), 257);
    parts.push(h, body, new Uint8Array((512 - (body.length % 512)) % 512));
  }
  parts.push(new Uint8Array(1024));
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

async function gzip(b: Uint8Array): Promise<ArrayBuffer> {
  return new Response(new Blob([b as BlobPart]).stream().pipeThrough(new CompressionStream("gzip"))).arrayBuffer();
}

async function sri(b: ArrayBuffer) {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-512", b));
  return "sha512-" + btoa(String.fromCharCode(...d));
}

describe("installing packages from npm", () => {
  it("reads both kinds of lockfile, leaving out dev and one-platform packages", () => {
    const v3 = fromLock({
      lockfileVersion: 3,
      packages: {
        "": { name: "me" },
        "node_modules/a": { version: "1.0.0", resolved: "https://registry.npmjs.org/a/-/a-1.0.0.tgz", integrity: "sha512-x" },
        "node_modules/a/node_modules/b": { version: "2.0.0" },
        "node_modules/jest": { version: "29.0.0", dev: true },
        "node_modules/@esbuild/linux-x64": { version: "0.20.0", os: ["linux"], cpu: ["x64"], optional: true },
        "node_modules/mine": { link: true, resolved: "packages/mine" },
        "node_modules/evil": { version: "1.0.0", resolved: "https://evil.example/evil.tgz" },
      },
    });
    expect(v3.wants.map((w) => [w.at, w.version])).toEqual([["node_modules/a", "1.0.0"], ["node_modules/a/node_modules/b", "2.0.0"], ["node_modules/evil", "1.0.0"]]);
    expect(v3.wants[1].tarball).toBe("https://registry.npmjs.org/b/-/b-2.0.0.tgz");
    expect(v3.wants[2].tarball).toBe("https://registry.npmjs.org/evil/-/evil-1.0.0.tgz"); // only ever the public registry
    expect([...v3.links]).toEqual([["node_modules/mine", "packages/mine"]]);
    const v1 = fromLock({ lockfileVersion: 1, dependencies: { a: { version: "1.0.0", dependencies: { b: { version: "2.0.0" } } }, t: { version: "1.0.0", dev: true } } });
    expect(v1.wants.map((w) => w.at)).toEqual(["node_modules/a", "node_modules/a/node_modules/b"]);
  });

  it("picks versions like npm and nests a clashing one", async () => {
    const docs: Record<string, unknown> = {
      a: { "dist-tags": { latest: "1.2.0" }, versions: { "1.0.0": {}, "1.2.0": { dependencies: { c: "^1.0.0" } }, "2.0.0": {} } },
      b: { "dist-tags": { latest: "1.0.0" }, versions: { "1.0.0": { dependencies: { c: "^2.0.0" } } } },
      c: { "dist-tags": { latest: "2.1.0" }, versions: { "1.5.0": {}, "2.1.0": {} } },
    };
    const f: Fetcher = async (url) => {
      const name = decodeURIComponent(url.split("/").pop()!);
      return { ok: name in docs, status: name in docs ? 200 : 404, json: async () => docs[name], arrayBuffer: async () => new ArrayBuffer(0) };
    };
    const { wants, failed } = await resolveTree({ a: "^1.0.0", b: "*", gone: "^1.0.0" }, f);
    expect(wants.map((w) => `${w.at}@${w.version}`)).toEqual(["node_modules/a@1.2.0", "node_modules/b@1.0.0", "node_modules/c@1.5.0", "node_modules/b/node_modules/c@2.1.0"]);
    expect(failed).toEqual([{ name: "gone", why: "not found on the npm registry" }]);
  });

  it("unpacks code and JSON, and refuses a download that doesn't match its hash", async () => {
    const files = untar(tar({ "index.js": "module.exports = 1", "README.md": "# hi" }));
    expect([...files.keys()]).toEqual(["index.js", "README.md"]);
    const gz = await gzip(tar({ "package.json": '{"name":"a"}', "index.js": "module.exports = 1", "index.d.ts": "x", "logo.png": "png" }));
    const good = await sri(gz);
    expect(await matches(gz, good)).toBe(true);
    const f = (bytes: ArrayBuffer): Fetcher => async () => ({ ok: true, status: 200, json: async () => ({}), arrayBuffer: async () => bytes });
    const lock = (integrity: string) => ({ packages: { "node_modules/a": { version: "1.0.0", integrity } } });
    const ok = await install({}, lock(good), f(gz));
    expect([...ok.files.keys()].sort()).toEqual(["/repo/node_modules/a/index.js", "/repo/node_modules/a/package.json"]);
    const bad = await install({}, lock(good.replace(/.$/, "A") === good ? good.replace(/.$/, "B") : good.replace(/.$/, "A")), f(gz));
    expect(bad.files.size).toBe(0);
    expect(bad.failed[0].why).toMatch(/integrity/);
  });
});
