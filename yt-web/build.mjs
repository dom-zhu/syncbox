// Builds the client-side converter bundle served at /assets/convert.js.
// Run from the repo root: node yt-web/build.mjs
import { build } from "esbuild";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const outfile = resolve(here, "public/assets/convert.js");
mkdirSync(dirname(outfile), { recursive: true });

const result = await build({
  entryPoints: [resolve(here, "client/convert.js")],
  outfile,
  bundle: true,
  format: "iife",
  minify: true,
  target: ["es2022"],
  legalComments: "none",
  metafile: true,
  logLevel: "info",
});

const bytes = Object.values(result.metafile.outputs)[0]?.bytes ?? 0;
console.log(`built ${outfile} (${(bytes / 1024).toFixed(0)} KiB)`);
