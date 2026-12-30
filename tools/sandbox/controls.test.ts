// Holds docs/security-controls.md to the files: every path in it exists, and no control has lost its row.
// Whether a row still tells the truth stays with the reader. Also holds that this folder has an owner,
// and two passages of this folder's README that somebody acts on: who allows a rebuild, and where the GitHub token lies.
// After test/security-controls.test.ts in agent-harness-core.
import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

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

// GitHub goes by the last line that fits, so a later or deeper one could take the owner away again. The publish tool refuses a
// pattern that does not begin with a slash or that holds a wildcard, so such a line counts as one that fits.
const entries = lines(".github/CODEOWNERS").filter((line) => !line.startsWith("#")).map((line) => line.trim().split(/\s+/));
test("the sandbox's own folder has a code owner, and no other line speaks about it", () => {
  const own = "/tools/sandbox/";
  expect(entries.filter(([pattern]) => !/^\/[A-Za-z0-9._/-]+$/.test(pattern!) || own.startsWith(pattern!) || pattern!.startsWith(own))).toEqual([[own, "@Cringely"]]);
});

// So that a control cannot move to a place where the reviewer App's approval is enough.
test("every file in the register has a code owner", () => {
  const isOwned = (path: string) => entries.some(([pattern, owner]) => owner === "@Cringely" && (pattern!.endsWith("/") ? `/${path}`.startsWith(pattern!) : `/${path}` === pattern));
  expect(isOwned("elsewhere/gate.ts")).toBe(false);
  expect(rows.flatMap(({ cells }) => [...paths(cells[2]!), ...paths(cells[3]!)]).filter((path) => !isOwned(path))).toEqual([]);
});

// An agent that coordinates reads this before it destroys a machine, so the text may not claim an OK that nobody gave.
test("a rebuild waits for the operator's OK", () => {
  const list = readme.slice(readme.indexOf("## The rebuild list"), readme.indexOf("## Run a task"));
  expect(list).toContain("Ask for the operator's OK first");
});
// Whoever revokes after a break-in goes by this row. The publish tool asks gh for the same token, and pre-push gets it from git push.
test("the README names every program that is given the GitHub token", () => {
  const row = readme.split(/\r?\n/).filter((line) => line.startsWith("| GitHub token "));
  expect(row).toHaveLength(1);
  const where = row[0]!.split(" | ")[1]!;
  expect(["`git push`", "`pre-push`", "publish tool"].filter((name) => !where.includes(name))).toEqual([]);
});
