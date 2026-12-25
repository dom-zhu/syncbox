// Bundles public/* into src/assets.js so the Worker serves them itself.
import { readFileSync, writeFileSync } from "node:fs";
const files = { "/": ["index.html", "text/html; charset=utf-8"], "/style.css": ["style.css", "text/css; charset=utf-8"], "/app.js": ["app.js", "text/javascript; charset=utf-8"], "/longplay.js": ["longplay.js", "text/javascript; charset=utf-8"], "/qrcode.js": ["qrcode.js", "text/javascript; charset=utf-8"],
  "/admin": ["admin.html", "text/html; charset=utf-8"], "/admin.css": ["admin.css", "text/css; charset=utf-8"], "/admin.js": ["admin.js", "text/javascript; charset=utf-8"] };
const out = {};
for (const [path, [file, type]] of Object.entries(files)) out[path] = { type, body: readFileSync(new URL("./public/" + file, import.meta.url), "utf8") };
writeFileSync(new URL("./src/assets.js", import.meta.url), "export default " + JSON.stringify(out) + ";\n");
console.log("built src/assets.js");
