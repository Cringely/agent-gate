// Holds docs/security-controls.md to the files: every path in it exists, and no control has lost its row.
// Whether a row still tells the truth stays with the reader. Also holds that this folder has an owner.
// After test/security-controls.test.ts in agent-harness-core.
import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "../..");
const lines = (file: string) => readFileSync(join(ROOT, file), "utf8").split(/\r?\n/).filter((line) => line.trim() !== "");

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
test("the sandbox's own folder has a code owner, and no other line speaks about it", () => {
  const entries = lines(".github/CODEOWNERS").filter((line) => !line.startsWith("#")).map((line) => line.trim().split(/\s+/));
  const own = "/tools/sandbox/";
  expect(entries.filter(([pattern]) => !/^\/[A-Za-z0-9._/-]+$/.test(pattern!) || own.startsWith(pattern!) || pattern!.startsWith(own))).toEqual([[own, "@Cringely"]]);
});
