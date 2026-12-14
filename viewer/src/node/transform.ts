// ES modules and TypeScript -> CommonJS, for the browser sandbox's module loader. Sucrase keeps
// every line where it was, so error messages point at the same lines as the repo's files.

import { transform as sucrase, type Transform } from "sucrase";

export function toCommonJs(code: string, file: string, how: { ts: boolean; jsx: boolean; esm: boolean }): string {
  const transforms: Transform[] = [];
  if (how.ts) transforms.push("typescript");
  if (how.jsx) transforms.push("jsx");
  if (how.esm || how.ts) transforms.push("imports");
  if (!transforms.length) return code;
  const out = sucrase(code, {
    transforms,
    filePath: file,
    production: true,
    disableESTransforms: true,
    // import x from "cjs" gives module.exports, as Node does
    enableLegacyTypeScriptModuleInterop: false,
    preserveDynamicImport: false,
  }).code;
  // string export names (export { x as "a-b" }) come out as exports."a-b": make them exports["a-b"]
  return out.replace(/\bexports\.\s*(['"])((?:(?!\1)[^\\\n])*)\1(\s*=)/g, "exports[$1$2$1]$3");
}
