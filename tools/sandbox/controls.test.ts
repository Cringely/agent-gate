// Holds docs/security-controls.md to the files: every path in it exists, and no control has lost its row.
// Whether a row still tells the truth stays with the reader. Also holds the code owner's paths, what CI runs,
// and two passages of this folder's README that somebody acts on: who allows a rebuild, and where the GitHub token lies.
// After test/security-controls.test.ts in agent-harness-core.
import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathProblem } from "./gate/gate";
import { childEnv } from "./guard";

const ROOT = join(import.meta.dir, "../..");
const lines = (file: string) => readFileSync(join(ROOT, file), "utf8").split(/\r?\n/).filter((line) => line.trim() !== "");

const readme = readFileSync(join(ROOT, "tools/sandbox/README.md"), "utf8");
const PATHS = /^`[^`]+`(, `[^`]+`)*$/;
// With its blank lines, because GitHub ends the table at the first one and shows the rest as text.
const register = readFileSync(join(ROOT, "docs/security-controls.md"), "utf8").trimEnd().split(/\r?\n/);
// The table is the end of the file, so whatever stands below its second line has to be a row.
const rows = register.slice(register.findIndex((line) => /^\|(-+\|)+$/.test(line)) + 1)
  .map((line) => ({ line, cells: line.replace(/^\| | \|$/g, "").split(" | ") }));
const paths = (cell: string) => cell.split(", ").map((path) => path.slice(1, -1));

test("every row of the register has a control, a sentence, its files and its tests", () => {
  expect(rows.filter(({ line, cells }) => !line.startsWith("| ") || !line.endsWith(" |") || cells.length !== 4 || cells.some((cell) => cell.trim() === "") || !PATHS.test(cells[2]!) || !PATHS.test(cells[3]!)).map(({ line }) => line)).toEqual([]);
  expect(rows.flatMap(({ cells }) => paths(cells[3]!)).filter((path) => !path.endsWith(".test.ts"))).toEqual([]);
});
test("every path in the register exists", () => {
  expect(rows.flatMap(({ cells }) => [...paths(cells[2]!), ...paths(cells[3]!)]).filter((path) => !existsSync(join(ROOT, path)))).toEqual([]);
});
// Every one by name, so that a row cannot get lost. A new control adds its name here.
test("the register has one row for each control", () => expect(rows.map(({ cells }) => cells[0]!)).toEqual([
  "Broker rules", "Broker lease", "Broker server", "Gateway command", "Firewall probe", "Patch gate",
  "Patch gate check files", "Patch gate process", "Credential placement", "Worker image", "Worker job", "Gateway image",
  "Host network", "Machine firewalls", "Machine build", "Host watch", "Start check", "Runner token",
  "Host preflight", "Runner's children", "Runner's own checkout", "Term list", "Runner config", "Run states",
  "Run store", "Run verdict", "Coordinator line", "Proxmox client", "Runner's SSH", "Run start",
  "Run result", "Records of a run", "Runner commands", "Checks before the push", "Publish", "Publish token",
  "Feedback for a later round", "Check results", "Ownership",
]));

const entries = lines(".github/CODEOWNERS").filter((line) => !line.startsWith("#")).map((line) => line.trim().split(/\s+/));
// Every line, so that none is lost, added or put behind another one without a change here.
test("the code owner's paths are these", () => expect(entries).toEqual([
  "/.github/", "/.gitattributes", "/.gitleaks.toml", "/.gitleaksignore", "/test/", "/tools/sandbox/", "/CONTRIBUTING.md",
  "/bunfig.toml", "/package.json", "/tsconfig.json", "/jsconfig.json", "/bun.lock", "/bun.lockb",
].map((path) => [path, "@Cringely"])));

// GitHub goes by the last line that fits.
const ownerOf = (path: string) => entries.findLast(([pattern]) => (pattern!.endsWith("/") ? `/${path}`.startsWith(pattern!) : `/${path}` === pattern))?.[1];
// So that a control cannot move to a place where the reviewer App's approval is enough.
test("every file in the register has a code owner", () => {
  expect(ownerOf("elsewhere/gate.ts")).toBeUndefined();
  expect(rows.flatMap(({ cells }) => [...paths(cells[2]!), ...paths(cells[3]!)]).filter((path) => ownerOf(path) !== "@Cringely")).toEqual([]);
});

const tracked = (): string[] => {
  const end = Bun.spawnSync(["git", "-C", ROOT, "ls-files", "-z"], { env: childEnv(process.env), stdout: "pipe", stderr: "ignore" });
  const files = end.exitCode === 0 ? end.stdout.toString().split(String.fromCharCode(0)).slice(0, -1) : [];
  // Without git or outside a clone the list is empty, and every look at it would pass.
  expect(files).toContain("tools/sandbox/controls.test.ts");
  return files;
};
// CODEOWNERS goes by case and Windows does not, so there a file in tools/Sandbox/ lands beside the owned ones, and Bun can load it in
// place of one of them. For the patch gate's set of plain names, lower case is all there is to compare. Outside of it a file system can
// take one name for another in ways that nobody lists here: a long s for an s, or SANDBO~1 for the folder's long name.
const landsElsewhere = (path: string) => pathProblem(path) === "path-unsafe" || entries.some(([pattern]) => `/${path}/`.toLowerCase().startsWith(pattern!.toLowerCase()) && !`/${path}/`.startsWith(pattern!));
test.each<[string, boolean]>([
  ["tools/Sandbox/errors.tsx", true], ["TOOLS/sandbox/errors.tsx", true], ["Test/a.ts", true], [".GitHub/workflows/test.yml", true], ["Package.json", true], ["tools/SANDBO~1/errors.tsx", true], ["a/b~2.ts", true],
  // The long s, the Kelvin sign and the zero-width joiner.
  [`tools/${String.fromCodePoint(0x17f)}andbox/errors.tsx`, true], [`.gitlea${String.fromCodePoint(0x212a)}s.toml`, true], [`tools/sand${String.fromCodePoint(0x200d)}box/errors.tsx`, true],
  ["tools/sandbox/errors.ts", false], ["tools/sandbox/Errors.tsx", false], ["tools/other/errors.ts", false], ["docs/Test/a.md", false], ["package.json", false], ["docs/a-plain_name.2.md", false],
])("on Windows %s lands in place of an owned path: %p", (path, lands) => expect(landsElsewhere(path)).toBe(lands));
test("no file of this repository lands in place of an owned path", () => expect(tracked().filter(landsElsewhere)).toEqual([]));

// Settings and modules that Bun looks for around the code it loads, so one of them can change what owned code does. In the root this test
// is no help: a jsconfig.json there can send every import elsewhere and end the run with success before any test. So it has a line of its
// own in CODEOWNERS, like the tsconfig.json. git reads the last one: of two .gitattributes the deeper one wins, so with one in tools/ a
// new checkout has other text in the sandbox's files, such as Windows line ends in its scripts, and git status calls it clean.
const SETTINGS = ["package.json", "tsconfig.json", "jsconfig.json", "bunfig.toml", ".gitattributes"];
const changesOwned = (path: string) => {
  const parts = path.toLowerCase().split("/"), name = parts.at(-1)!;
  return ownerOf(path) !== "@Cringely" && (SETTINGS.includes(name) || name === ".env" || name.startsWith(".env.") || parts.includes("node_modules"));
};
test.each<[string, boolean]>([
  ["tools/package.json", true], ["tools/tsconfig.json", true], ["tools/jsconfig.json", true], ["tools/bunfig.toml", true], ["docs/package.json", true], ["tools/Package.json", true],
  [".env", true], [".env.local", true], ["tools/.env", true], ["tools/.env.test", true], ["node_modules/a/index.js", true], ["tools/node_modules/a/index.js", true], ["node_modules", true],
  ["tools/.gitattributes", true], ["docs/.gitattributes", true], ["tools/.GitAttributes", true], [".gitattributes", false], ["tools/sandbox/host/.gitattributes", false], ["tools/a.gitattributes", false],
  ["package.json", false], ["tsconfig.json", false], ["jsconfig.json", false], ["bunfig.toml", false], ["tools/sandbox/package.json", false], ["test/.env", false], ["docs/a-package.json", false], [".envrc", false], ["docs/node_modules.md", false],
])("%s can change what owned files hold or do and has no owner: %p", (path, changes) => expect(changesOwned(path)).toBe(changes));
test("no file that can change what owned files hold or do is without an owner", () => expect(tracked().filter(changesOwned)).toEqual([]));

// With a plain "bun test" one more test file anywhere, which nobody has to own, could end the whole run with success.
test("CI runs the two owned folders of tests by name, and no test lies elsewhere", () => {
  expect(lines(".github/workflows/test.yml").filter((line) => /\bbun\s+test\b/.test(line) && !/^\s*(#|(- )?name:)/.test(line)).map((line) => line.trim())).toEqual(["run: bun test ./test ./tools/sandbox"]);
  expect(tracked().filter((path) => /[._](test|spec)\.[cm]?[jt]sx?$/i.test(path) && !/^(test|tools\/sandbox)\//.test(path))).toEqual([]);
});

// An agent that coordinates reads this before it destroys a machine, so the text may not claim an OK that nobody gave.
test("a rebuild waits for the operator's OK", () => {
  const list = readme.slice(readme.indexOf("## The rebuild list"), readme.indexOf("## Run a task"));
  // As the beginning of a sentence, so that no word in front turns it around.
  expect(list).toMatch(/(^|\. )Ask for the operator's OK first/m);
});
// Whoever revokes after a break-in goes by this row. The publish tool asks gh for the same token, and pre-push gets it from git push.
test("the README names every program that is given the GitHub token", () => {
  const row = readme.split(/\r?\n/).filter((line) => line.startsWith("| GitHub token "));
  expect(row).toHaveLength(1);
  const where = row[0]!.split(" | ")[1]!;
  expect(["environment of gh,", "`git push`", "`pre-push`", "publish tool"].filter((name) => !where.includes(name))).toEqual([]);
});
