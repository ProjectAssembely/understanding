import { readFileSync } from "node:fs";
import { defineConfig } from "vite";

// The libraries bundled into the worker, whose licences travel with it.
const BUNDLED = ["sucrase", "lines-and-columns", "ts-interface-checker", "buffer", "base64-js", "ieee754", "events", "path-browserify", "semver"];

const notices = BUNDLED.map((name) => {
  const pkg = JSON.parse(readFileSync(`node_modules/${name}/package.json`, "utf8"));
  const text = readFileSync(`node_modules/${name}/LICENSE`, "utf8").trim().replace(/\*\//g, "* /");
  return `${name} ${pkg.version} (${pkg.license})\n\n${text}`;
});
const banner = `/*! The browser sandbox's JavaScript worker for Understanding (Apache-2.0).\n * It bundles these libraries, under their own licences:\n\n${notices.join("\n\n----\n\n")}\n*/`;

// The browser sandbox's JavaScript worker, built as its own file next to the map: the helper
// serves it with a Content-Security-Policy of its own (see serve.py), stricter than the page's
// in what it may load and the only place program code may be compiled.
export default defineConfig({
  build: {
    outDir: "../src/understanding/viewer_dist",
    emptyOutDir: false,
    lib: {
      entry: "src/node/node.worker.ts",
      formats: ["iife"],
      name: "understandingNodeWorker",
      fileName: () => "node-worker.js",
    },
    minify: true,
  },
  plugins: [
    {
      name: "licences",
      generateBundle(_options: unknown, bundle: Record<string, { type: string; code?: string }>) {
        for (const chunk of Object.values(bundle)) if (chunk.type === "chunk") chunk.code = `${banner}\n${chunk.code}`;
      },
    },
  ],
});
