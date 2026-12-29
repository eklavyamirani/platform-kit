// dist/: the browser library as an app copies it, with its version in the first line: platform-kit.mjs (an ES module), and
// platform-kit.js for a page with plain <script> tags (the same functions on PlatformKit).
import fs from "node:fs";

const root = new URL("..", import.meta.url), at = (p) => new URL(p, root);
const { version } = JSON.parse(fs.readFileSync(at("package.json"), "utf8"));
const source = fs.readFileSync(at("browser/platform-kit.mjs"), "utf8");
const head = `// platform-kit ${version}, a copy: change it in its own repository (eklavyamirani/platform-kit), not here.\n`;
const names = [...source.matchAll(/^export (?:async )?(?:function|const) (\w+)/gm)].map((m) => m[1]);
const plain = source.replace(/^export /gm, "");
if (!names.length || /^(import|export)\b/m.test(plain)) throw new Error("platform-kit.mjs has an import or export this can't turn into a plain script");
fs.mkdirSync(at("dist"), { recursive: true });
fs.writeFileSync(at("dist/platform-kit.mjs"), head + source);
fs.writeFileSync(at("dist/platform-kit.js"), `${head}globalThis.PlatformKit = (() => {\n"use strict";\n${plain}return { ${names.join(", ")} };\n})();\n`);
console.log(`dist/: platform-kit ${version} (${names.join(", ")})`);
