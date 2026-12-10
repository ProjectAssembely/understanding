import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { viteSingleFile } from "vite-plugin-singlefile";

// Builds one self-contained HTML file. The Python package injects analysis.json into it,
// so a report is a single file that opens offline with no server.
export default defineConfig({
  plugins: [react(), viteSingleFile()],
  build: {
    outDir: "../src/understanding/viewer_dist",
    emptyOutDir: true,
  },
});
