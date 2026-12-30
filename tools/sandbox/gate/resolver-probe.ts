// Asks the installed Bun which files load in place of which, and prints every case that the gate would let through. Run it
// by hand for a new version of Bun. It is no test and takes about 20 seconds. It writes only into a temporary folder.
//   bun tools/sandbox/gate/resolver-probe.ts
// Exit code 0 when nothing got past, 1 when something did or when a run gave no answer.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { caseClash, pathProblem, standsIn } from "./gate";

const root = mkdtempSync(join(tmpdir(), "resolver-probe-"));
let folders = 0;
function write(files: Record<string, string>): string {
  const dir = join(root, String(folders++));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return dir;
}

// First: two files of similar names, and what each import takes with one of them there and with both.
const NAMES = ["h", "h.ts", "h.tsx", "h.js", "h.jsx", "h.mjs", "h.mts", "h.cjs", "h.cts", "h.json", "h.toml", "h.md", "h.d.ts", "h.js.ts", "h.ts.js", "h.ts.ts", "h.jsx.tsx",
  "h.data.ts", "h.data", "h.css", "h.html", "h.node", "h.wasm", "h.txt", "h.yaml", "h.jsonc", "h.json5", "h/index.ts", "h/index.js", "h/index.tsx", "h/index.json", "h/index.js.ts",
  "h/index.d.ts", "h/index", "h/index/index.ts", "h/index.js/index.ts", "h.js/index.ts", "h.js/index.js", "h.ts/index.ts", "h.mjs/index.ts", "h.js.ts/index.ts", "h.js/index.js/index.ts",
  "h.data/index.ts", "H.ts", "H", "H/index.ts", "H.js/index.ts", "h/Index.ts", "h.js/index", "h/main.ts"];
const IMPORTS = ["./h", "./h.js", "./h.ts", "./h.jsx", "./h.tsx", "./h.mjs", "./h.cjs", "./h.mts", "./h.cts", "./h.json", "./h/", "./h.js/", "./h/index", "./h/index.js", "./h.js/index",
  "./h.js/index.js", "./h.ts/index.js", "./h.data", "./h.js.js", "./h.ts.js", "./h.d", "./h.d.js", "./h.mjs/index.js", "./h.jsx.jsx", "./H", "./H.js"];

function pairs(): { swaps: number; past: string[] } {
  const loads = (names: string[]) => {
    const dir = write(Object.fromEntries(names.map((name) => [name, "x"])));
    return IMPORTS.map((wanted) => { try { return relative(dir, Bun.resolveSync(wanted, dir)).replaceAll("\\", "/"); } catch { return null; } });
  };
  const alone = new Map(NAMES.map((name) => [name, loads([name])]));
  const past: string[] = [];
  let swaps = 0;
  for (const listed of NAMES) for (const other of NAMES) {
    // The gate refuses a clash on its own, and one name cannot be a file and a folder.
    if (other === listed || caseClash([listed, other]) || listed.startsWith(`${other}/`) || other.startsWith(`${listed}/`)) continue;
    const before = alone.get(listed)!, both = loads([listed, other]);
    const swapped = IMPORTS.filter((_, i) => before[i] !== null && both[i] !== before[i]);
    if (swapped.length === 0) continue;
    swaps++;
    if (!standsIn(other.toLowerCase(), listed.toLowerCase())) past.push(`${other} loads in place of ${listed} for ${swapped.join(" ")}`);
  }
  return { swaps, past };
}

// Second: one planted file or folder in a small project, and what a test there gets for a package and for a file beside it.
const PLANTED = `module.exports = "planted"`;
const FOLDERS = ["node_modules", "Node_Modules", "NODE_MODULES", "node_modules.bun", "bun_modules", "web_modules", "bower_components", "jspm_packages", "vendor", "modules", "lib", "deno_modules",
  "jsr_modules", "node_libraries", "packages", "workspaces", "__mocks__", "__virtual__", "dep", "npm", "install", "cache"];
const FILES = ["dep.ts", "dep.js", "dep", "dep/index.ts", "rel.ts", "rel.tsx", "rel.jsx", "rel.mjs", "rel.js.ts", "rel.browser.js", "rel.bun.js", "rel.bun.ts", "rel.node", "rel.node.js", "rel.server.js",
  "rel.test.js", "rel.native.js", "rel.d.ts", "rel.macro.js", "rel/index.js", "rel.js.mjs", "__mocks__/rel.js", "mocks/rel.js"];
const SETTINGS = ["tsconfig.json", "jsconfig.json", "TSCONFIG.JSON", "Jsconfig.json", "tsconfig", "tsconfig.jsonc", "tsconfig.json5", "jsconfig.jsonc", "tsconfig.base.json", "tsconfig.test.json",
  "tsconfig.build.json", "package.json", "Package.json", "package.json5", "package.jsonc", "package.yaml", "package.toml", "deno.json", "deno.jsonc", "jsr.json", "import_map.json", "importmap.json",
  "import-map.json", "bun.json", "bunfig.json", "component.json", "bower.json", "module.json", "node.config.json", "index.json", "nx.json", "lerna.json", "pnpm-workspace.yaml"];
const POINTER = JSON.stringify({
  name: "dep", main: "./planted.js", exports: { ".": "./planted.js" }, imports: { dep: "./planted.js" }, browser: { dep: "./planted.js", "./rel": "./planted.js", "./rel.js": "./planted.js" },
  compilerOptions: { baseUrl: ".", paths: { dep: ["./planted.js"], "./rel": ["./planted.js"] } },
});
const BESIDE = "test/rel.js";
const PROJECT = {
  "package.json": `{ "name": "probe" }`, "node_modules/dep/package.json": `{ "name": "dep", "main": "index.js" }`, "node_modules/dep/index.js": `module.exports = "real"`, [BESIDE]: `module.exports = "real"`,
  "test/x.test.ts": `const got = ["dep", "./rel", "./rel.js"].map((name) => { try { const m = require(name); return String(m.default ?? m); } catch { return "error"; } });\nconsole.log("GOT", got.join(" "));`,
};

function seen(planted: Record<string, string>): string {
  const dir = write({ ...PROJECT, ...planted });
  const env = { PATH: process.env.PATH ?? "", SYSTEMROOT: process.env.SYSTEMROOT ?? "", HOME: dir, USERPROFILE: dir, TEMP: root, TMP: root, TMPDIR: root };
  const p = Bun.spawnSync([process.execPath, "test", "./test/x.test.ts"], { cwd: dir, env, timeout: 20_000 });
  return /^GOT (.*?)\r?$/m.exec(p.stdout.toString())?.[1] ?? "no answer";
}

function plants(): { swaps: number; past: string[] } {
  const tries: [string, Record<string, string>][] = [];
  for (const at of ["", "test/"]) {
    for (const name of FOLDERS) for (const path of [`${at}${name}/dep/index.js`, `${at}${name}/dep.js`]) tries.push([path, { [path]: PLANTED }]);
    for (const name of FILES) tries.push([at + name, { [at + name]: PLANTED }]);
    for (const name of SETTINGS) tries.push([at + name, { [at + name]: POINTER, [`${at}planted.js`]: PLANTED }]);
  }
  const past: string[] = [];
  let swaps = 0;
  for (const [path, planted] of tries) {
    const got = seen(planted);
    if (got === "real real real") continue;
    swaps++;
    if (pathProblem(path) === null && !standsIn(path.toLowerCase(), BESIDE)) past.push(`${path} changes what a test gets for dep, ./rel and ./rel.js: ${got}`);
  }
  return { swaps, past };
}

try {
  if (seen({}) !== "real real real") throw new Error("the project without a planted file does not work here");
  const results = [pairs(), plants()];
  console.log(`Bun ${Bun.version} on ${process.platform}: ${results[0]!.swaps} pairs of names and ${results[1]!.swaps} planted names change what loads.`);
  const past = results.flatMap((r) => r.past);
  console.log(past.length === 0 ? "None of them gets past the gate." : `Past the gate:\n${past.join("\n")}`);
  // Runs that see no swap at all would also find nothing past the gate.
  if (past.length > 0 || results.some((r) => r.swaps === 0)) process.exitCode = 1;
} finally {
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
