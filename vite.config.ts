import { readdirSync, readFileSync } from "node:fs";
import { defineConfig, type Plugin } from "vite";
import { completeLicenses } from "./scripts/licenses/frontend.mjs";
import react from "@vitejs/plugin-react";
import pdfjs from "pdfjs-dist/package.json" with { type: "json" };

// The worker resolves character maps, fonts and image decoders by name. Keep their
// package paths intact and version the directory for the remote server's immutable cache.
const pdfAssets: Plugin = {
  name: "pdf-assets",
  apply: "build",
  generateBundle() {
    const root = new URL("./node_modules/pdfjs-dist/", import.meta.url);
    const emit = (file: string) => this.emitFile({
      type: "asset",
      fileName: `assets/pdfjs-${pdfjs.version}/${file}`,
      source: readFileSync(new URL(file, root)),
    });
    emit("LICENSE");
    emit("legacy/build/pdf.worker.min.mjs");
    for (const dir of ["cmaps", "standard_fonts", "iccs", "wasm"]) {
      for (const name of readdirSync(new URL(dir, root))) {
        if (!/quickjs/i.test(name)) emit(`${dir}/${name}`);
      }
    }
  },
};

// Playwright opens hundreds of fresh pages. They need neither live edits nor inline source maps.
const browserTests = process.env.OMHER_PLAYWRIGHT_SERVER === "1";

export default defineConfig({
  plugins: [react(), pdfAssets, {
    name: "complete-license-inventory",
    apply: "build",
    generateBundle: {
      order: "post",
      handler(_, bundle) {
        const asset = bundle["third-party-licenses.json"];
        if (asset?.type !== "asset") throw Error("Missing Vite license asset");
        asset.source = JSON.stringify(completeLicenses(JSON.parse(String(asset.source))), null, 2);
      },
    },
  }],
  build: { license: { fileName: "third-party-licenses.json" } },
  clearScreen: false,
  // scripts/e2e-shards.sh starts several dev servers at once: each gets its own dep-optimizer cache so they never
  // write one node_modules/.vite together. Unset, Vite's default applies.
  cacheDir: process.env.OMHER_VITE_CACHE_DIR || undefined,
  ...(browserTests && {
    esbuild: { sourcemap: false },
    optimizeDeps: { esbuildOptions: { sourcemap: false } },
  }),
  server: { port: 5207, strictPort: true, ...(browserTests && { hmr: false }) },
  test: {
    environment: "node",
    include: ["src/**/*.test.ts", "src/**/*.test.tsx", "scripts/**/*.test.mjs", "remote/**/*.test.mjs"],
    setupFiles: ["src/i18n/testSetup.ts"],
  },
} as never);
