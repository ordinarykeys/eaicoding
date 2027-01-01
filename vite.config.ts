import { defineConfig, type Plugin } from "vite";
import { readFile } from "node:fs/promises";
import { gzipSync } from "node:zlib";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { fileURLToPath } from "url";
import path from "path";

// process is provided by @types/node
const host = process.env.TAURI_DEV_HOST;

const rootDir = fileURLToPath(new URL(".", import.meta.url));

/**
 * Dev-only plugin: when transformers.js / onnxruntime-web does
 *   await import('/ort/ort-wasm-simd-threaded.asyncify.mjs')
 * vite refuses, because /public/ files cannot be imported as source modules
 * (only fetched). Re-resolve those imports to the matching files in
 * node_modules/onnxruntime-web/dist so dev works without a CDN round-trip.
 *
 * In prod (vite build) `public/ort/*` is copied as-is into `dist/ort/`, served
 * over plain HTTP — fetch + import work fine there, no plugin needed.
 */
const ortMjsDevRedirect = {
  name: "ort-mjs-dev-redirect",
  apply: "serve" as const,
  enforce: "pre" as const,
  resolveId(source: string) {
    if (typeof source !== "string") return null;
    if (!source.startsWith("/ort/")) return null;
    const filename = source.slice("/ort/".length).split("?")[0];
    if (!filename) return null;
    return path.join(rootDir, "node_modules/onnxruntime-web/dist", filename);
  },
};

// Keep the large, read-only catalogs out of the JS parser. Dev and CLI use the source JSON.
const compressedCatalogs: Plugin = {
  name: "compressed-catalogs",
  apply: "build",
  enforce: "post",
  async transform(_, id) {
    if (!/\/(?:provider-catalog|jingyi-raw|jingyi-docs)\.json$/.test(id)) return;
    const json = await readFile(id);
    // A .gz suffix makes some HTTP servers decode the body before DecompressionStream.
    const ref = this.emitFile({ type: "asset", name: `${path.basename(id)}.bin`, source: gzipSync(json) });
    return `
      const response = await fetch(import.meta.ROLLUP_FILE_URL_${ref});
      if (!response.ok) throw new Error("Failed to load ${path.basename(id)}: " + response.status);
      const data = await new Response(response.body.pipeThrough(new DecompressionStream("gzip"))).json();
      export default data;
      ${id.endsWith("/jingyi-raw.json") ? "export const totalItems = data.totalItems;" : ""}
    `;
  },
};

function manualChunks(id: string) {
  if (id.includes("/node_modules/onnxruntime-")) return "onnxruntime";
  if (id.includes("/node_modules/@phosphor-icons/")) return "icons";
  if (/\/node_modules\/(react|react-dom|scheduler|@radix-ui|sonner)\//.test(id)) return "react";
  if (/\/node_modules\/(zod|jsonschema)\//.test(id)) return "validation";
  if (/\/node_modules\/(@tauri-apps|tailwind-merge|i18next|react-i18next)\//.test(id)) return "platform";
}

const rollupOptions = {
  output: {
    manualChunks,
    // Reuse the file prepared in public/ort instead of shipping a second 27 MB copy.
    assetFileNames({ names }: { names: string[] }) {
      return names.includes("ort-wasm-simd-threaded.asyncify.wasm")
        ? "ort/[name][extname]"
        : "assets/[name]-[hash][extname]";
    },
  },
};

// https://vite.dev/config/
export default defineConfig(async () => ({
  plugins: [ortMjsDevRedirect, compressedCatalogs, react(), tailwindcss()],
  build: { rollupOptions },
  worker: { format: "es" as const, rollupOptions },
  resolve: {
    alias: {
      "@": rootDir + "src",
      // Shiki accepts Vite's WASM initializer; keep the binary out of JavaScript.
      "shiki/wasm": "shiki/onig.wasm?init",
    },
  },
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
    host: host || false,
    hmr: host
      ? { protocol: "ws", host, port: 1421 }
      : undefined,
    watch: {
      ignored: ["**/src-tauri/**"],
    },
    fs: {
      // Allow vite to serve files from node_modules/onnxruntime-web/dist when
      // the dev redirect above resolves /ort/* to that path.
      allow: [rootDir],
    },
  },
}));
