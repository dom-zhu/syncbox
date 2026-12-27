// Bundles public/* into src/assets.js so the Worker serves them itself.
import { readFileSync, writeFileSync } from "node:fs";
import { build } from "esbuild";
// Client-side audio converter (shared with yt-web): yt-web/client/convert.js -> public/convert.js
await build({
  entryPoints: [new URL("./yt-web/client/convert.js", import.meta.url).pathname],
  outfile: new URL("./public/convert.js", import.meta.url).pathname,
  bundle: true,
  format: "iife",
  minify: true,
  target: ["es2022"],
  legalComments: "none",
  logLevel: "warning",
});
const files = { "/": ["index.html", "text/html; charset=utf-8"], "/style.css": ["style.css", "text/css; charset=utf-8"], "/app.js": ["app.js", "text/javascript; charset=utf-8"], "/convert.js": ["convert.js", "text/javascript; charset=utf-8"], "/longplay.js": ["longplay.js", "text/javascript; charset=utf-8"], "/qrcode.js": ["qrcode.js", "text/javascript; charset=utf-8"],
  "/admin": ["admin.html", "text/html; charset=utf-8"], "/admin.css": ["admin.css", "text/css; charset=utf-8"], "/admin.js": ["admin.js", "text/javascript; charset=utf-8"] };
const out = {};
for (const [path, [file, type]] of Object.entries(files)) out[path] = { type, body: readFileSync(new URL("./public/" + file, import.meta.url), "utf8") };
writeFileSync(new URL("./src/assets.js", import.meta.url), "export default " + JSON.stringify(out) + ";\n");
console.log("built src/assets.js");
