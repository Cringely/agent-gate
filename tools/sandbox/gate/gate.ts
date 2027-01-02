import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import type { Code } from "../codes";
import { isRecord } from "../json";
import refused from "./refused.json";

const DEVICE = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i;

// A short list of allowed characters covers streams, wildcards, backslashes, short names and lookalikes at once.
export function pathProblem(path: string): "path-unsafe" | "path-refused" | null {
  const segments = path.split("/");
  // Windows takes 260 characters for a whole path unless told otherwise, so 200 leave room for the folder of a checkout.
  if (path.length > 200 || !/^[A-Za-z0-9._\/-]+$/.test(path)) return "path-unsafe";
  if (segments.some((s) => s === "" || s.endsWith(".") || DEVICE.test(s))) return "path-unsafe";
  const lower = segments.map((s) => s.toLowerCase());
  const whole = lower.join("/");
  const named = lower.some((s) => refused.segments.includes(s) || refused.prefixes.some((p) => s.startsWith(p)) || refused.suffixes.some((x) => s.endsWith(x)));
  return named || refused.trees.some((t) => whole === t || whole.startsWith(`${t}/`)) ? "path-refused" : null;
}

// Control and format characters, line and paragraph separators, and everything Unicode says to ignore.
// Tab and line feed are the exceptions. A superset of the reviewer's UNSAFE_CHARS (tools/pr-review/types.ts in agent-harness-core).
const HIDDEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/gu;
export function stripHidden(text: string): string {
  return text.replace(HIDDEN, (c) => (c === "\t" || c === "\n" ? c : ""));
}
// The same characters, and the ones that hasHiddenCharacter looks for beside them, written out as JSON would write them. A text that
// held such a written one already reads alike afterward.
export function showHidden(text: string): string {
  const unit = (c: string, i: number) => `\\u${c.charCodeAt(i).toString(16).padStart(4, "0")}`;
  return text.replace(SHOWN, (c) => (c === "\t" || c === "\n" ? c : c.split("").map((_, i) => unit(c, i)).join("")));
}
// Private use, the blank braille pattern and every space but the plain one look like nothing or like something else.
// stripHidden leaves them in, because text that lost a space would join two words.
const ODD = /[\p{Co}\u2800]|(?! )\p{Zs}/u;
const SHOWN = new RegExp(`${HIDDEN.source}|${ODD.source}`, "gu");
export function hasHiddenCharacter(line: string): boolean {
  return stripHidden(line) !== line || ODD.test(line);
}

export function* addedLines(diff: string): Generator<string> {
  const lines = diff.split("\n");
  for (let i = 0; i < lines.length; ) {
    const hunk = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(lines[i++]!);
    if (!hunk) continue;
    let removed = Number(hunk[1] ?? 1);
    let added = Number(hunk[2] ?? 1);
    while (removed + added > 0 && i < lines.length) {
      const line = lines[i++]!;
      if (line.startsWith("+")) { added--; yield line.slice(1); }
      else if (line.startsWith("-")) removed--;
      else if (!line.startsWith("\\")) { removed--; added--; } // Context counts on both sides. Skipping it loses count of a later hunk.
    }
  }
}

// Files and all their folders. Two spellings of one name are a clash.
export function caseClash(names: Iterable<string>): boolean {
  const spelled = new Map<string, string>();
  for (const name of names) {
    const parts = name.split("/");
    for (let i = 1; i <= parts.length; i++) {
      const prefix = parts.slice(0, i).join("/");
      const known = spelled.get(prefix.toLowerCase());
      if (known !== undefined && known !== prefix) return true;
      spelled.set(prefix.toLowerCase(), prefix);
    }
  }
  return false;
}

export const GATE_CODES = ["patch-size", "patch-unreadable", "empty-patch", "file-count", "diff-size", "mode", "binary", "path-unsafe",
  "path-refused", "case-clash", "check-file-changed", "hidden-character"] as const satisfies readonly Code[];
export type GateCode = (typeof GATE_CODES)[number];
export interface GateInput { gitDir: string; onto: string; base: string; maxDiffBytes: number; checkFiles: string[] }
export interface GateFile { path: string; isNew: boolean }     // isNew: not in base, also when an earlier round added it
export type GateResult = { ok: true; tree: string; files: GateFile[]; diffBytes: number } | { ok: false; code: GateCode };

// "x.js.ts" shares its stem with "x.ts", because an import of "./x.js" takes either.
const stem = (path: string) => path.replace(/(\.[cm]?[jt]sx?)*\.[^.\/]+$/, "");
// Whether Bun could load one file in place of a listed one: "h.tsx" for "h.ts", and "h.ts" for "h/index.ts" or for the folder "h/".
// A folder may be named like a script. An import of "./h.js" takes "h.ts" before "h.js/index.ts".
// The path itself is on the list because an import of "./h.data" takes a file of just that name before "h.data.ts".
// Pass both in lower case. Bun ignores letter case when it looks for an import, so "H" loads in place of "h.ts" too, also in a case-sensitive folder.
// Exported for resolver-probe.ts.
export const standsIn = (path: string, listed: string) => {
  const name = stem(listed);
  const folder = /^(.*)\/(?:index)?$/.exec(name)?.[1];
  const names = folder === undefined ? [name] : [name, folder, stem(`${folder}.ts`)];
  return names.includes(path) || names.includes(stem(path));
};

// Where bun test keeps the values that a test file expects from toMatchSnapshot().
const snapshotOf = (listed: string) => posix.join(posix.dirname(listed), "__snapshots__", `${posix.basename(listed)}.snap`).toLowerCase();

// The files with which Bun 1.3.14 fills process.env. NODE_PATH in one sends a bare import to any folder.
const ENV_FILE = /(^|\/)\.env(\.(development|production|test))?(\.local)?$/i;

// Every value of a settings file with the path of its key, such as "test.preload". A list and an empty table are values.
function* settings(value: unknown, path = ""): Generator<[string, unknown]> {
  if (!isRecord(value) || (path !== "" && Object.keys(value).length === 0)) return yield [path, value];
  for (const [key, inner] of Object.entries(value)) yield* settings(inner, path === "" ? key : `${path}.${key}`);
}

// Many keys send an import, or Bun's start, to a file that a patch may write: "extends", "paths" and "baseUrl" in tsconfig.json,
// "imports", "exports" and "main" in package.json, "preload" and "root" in bunfig.toml. So only the keys in refused.json may
// be there, and a preloaded file must be one that a patch may not change. In that list a dot at the end stands for a whole table.
function checkSettings(given: string[], read: (path: string) => string): void {
  if (given.some((p) => ENV_FILE.test(p))) throw new Error("an .env file is in the commit");
  // The check runs on what git archive writes. "export-ignore" keeps a file out of that and leaves it in the merge, "ident",
  // "filter" and others change the text, and "-diff" hides it from a reader. A pattern in quotes that holds a space stops too.
  for (const file of given.filter((p) => posix.basename(p).toLowerCase() === ".gitattributes")) for (const line of read(file).split("\n")) {
    const [pattern, ...attributes] = line.trim().split(/\s+/);
    if (!pattern!.startsWith("#") && !attributes.every((a) => refused.attributes.includes(a))) throw new Error("an attribute is not in refused.json");
  }
  for (const [name, known] of Object.entries<string[]>(refused.settings)) for (const file of given.filter((p) => posix.basename(p).toLowerCase() === name)) {
    // Bun's own parsers, because the two JSON files may hold comments. Of two equal keys Bun goes by the first and the
    // parser returns the last, but either way the key is seen here.
    const parsed: unknown = name.endsWith(".toml") ? Bun.TOML.parse(read(file)) : Bun.JSONC.parse(read(file));
    for (const [key, value] of settings(parsed)) {
      if (!known.some((k) => (k.endsWith(".") ? `${key}.`.startsWith(k) : key === k))) throw new Error("a settings file has a key that is not in refused.json");
      if (name !== "bunfig.toml" || !/^(test\.)?preload$/.test(key)) continue;
      for (const entry of Array.isArray(value) ? value : [value]) {
        // Only the exact name of a file proves which one Bun loads.
        const target = typeof entry === "string" && entry.startsWith("./") ? posix.join(posix.dirname(file), entry) : "";
        if (!given.includes(target) || pathProblem(target) !== "path-refused") throw new Error("a preloaded file is not in refused.json");
      }
    }
  }
}

// Names and removed lines may be old text that is not UTF-8. A name like that then fails pathProblem.
const loose = new TextDecoder();
const list = (bytes: Uint8Array) => loose.decode(bytes).split("\0").filter((s) => s !== "");

// For start, which looks at a commit in its own process. A patch is judged in a child that has a limit of its own.
const GIT_LIMIT_MS = 60_000;
// git on a bare clone, in a new empty folder that the caller deletes.
function openGit(gitDir: string) {
  const dir = mkdtempSync(join(tmpdir(), "sandbox-gate-"));
  const env = { PATH: process.env.PATH ?? "", SYSTEMROOT: process.env.SYSTEMROOT ?? "", GIT_INDEX_FILE: join(dir, "index"), GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_ATTR_NOSYSTEM: "1", GIT_NO_REPLACE_OBJECTS: "1", LC_ALL: "C" };
  // Windows sets core.ignorecase in a new clone, which could fold the very names caseClash() looks for.
  // The user's own attributes, which git reads without any settings file, could change the size of the diff.
  const spawn = (args: string[], stdin?: Uint8Array) => Bun.spawnSync(["git", "--git-dir", gitDir, "-c", "core.ignorecase=false", "-c", "core.attributesFile=/dev/null", ...args], { cwd: dir, env, stdin: stdin ?? "ignore", timeout: GIT_LIMIT_MS });
  const git = (args: string[]): Uint8Array => {
    const p = spawn(args);
    if (p.exitCode !== 0) throw new Error(`git ${args[0]} exited ${p.exitCode}`);
    return new Uint8Array(p.stdout);
  };
  return { dir, spawn, git };
}

type Commit = Pick<GateInput, "onto" | "checkFiles">;
function checkTree({ onto, checkFiles }: Commit, git: (args: string[]) => Uint8Array): string[] {
  // "<mode> <type> <id>", a tab and the path. A link at a protected name would show the text of a file that a patch may change.
  const listing = list(git(["ls-tree", "-r", "-z", onto]));
  if (!listing.every((entry) => /^100(644|755) /.test(entry))) throw new Error("the commit holds a link or a submodule");
  const given = listing.map((entry) => entry.slice(entry.indexOf("\t") + 1));
  // An entry that names nothing, such as "./a.test.ts", would protect nothing, and no rule below would say so.
  if (!checkFiles.every((c) => given.some((p) => (c.endsWith("/") ? p.startsWith(c) : p === c)))) throw new Error("a check file is not in the commit");
  checkSettings(given, (path) => new TextDecoder("utf-8", { fatal: true }).decode(git(["cat-file", "blob", `${onto}:${path}`])));
  return given;
}

// Throws when the gate would stop at the commit itself, whatever the patch. start asks this before a run is paid for.
export function checkCommit({ gitDir, ...commit }: Commit & Pick<GateInput, "gitDir">): void {
  const { dir, git } = openGit(gitDir);
  try {
    // runGate gives this one a code of its own, because a patch can cause it too.
    if (caseClash(checkTree(commit, git))) throw new Error("two names in the commit differ only in letter case");
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

export function runGate(input: GateInput, patch: Uint8Array): GateResult {
  const no = (code: GateCode) => ({ ok: false, code }) as const;
  if (patch.length === 0) return no("empty-patch");
  if (patch.length > input.maxDiffBytes) return no("patch-size");
  // Only text may come back. Refused before git reads it, because a small binary patch can unpack to a huge file.
  // Every line inside a text change starts with a space, a plus, a minus or a backslash, so this is never one.
  if (Buffer.from(patch).includes("\nGIT binary patch")) return no("binary");
  const { dir, spawn, git } = openGit(input.gitDir);
  const utf8 = new TextDecoder("utf-8", { fatal: true });
  const names = (id: string) => list(git(["ls-tree", "-r", "-z", "--name-only", id]));
  try {
    git(["read-tree", input.onto]);
    checkTree(input, git);
    // Counted before git builds anything, because each short entry can copy or edit a large file again.
    // maxFiles is 100, as the approved design has it: more than a person reads with care in one change, and the gate starts a git for each file.
    const entries = spawn(["apply", "--numstat", "-z", "-"], patch);
    if (entries.exitCode !== 0) return no("patch-unreadable");
    if (list(entries.stdout).length > refused.maxFiles) return no("file-count");
    const applied = spawn(["apply", "--cached", "--whitespace=nowarn", "-"], patch).exitCode === 0;
    // Nothing returned may land on disk. git works in this folder, so the index must be all it left here.
    if (readdirSync(dir).some((name) => name !== "index")) throw new Error("git wrote a file");
    if (!applied) return no("patch-unreadable");
    const tree = utf8.decode(git(["write-tree"])).trim();

    // ":<old mode> <new mode> <old id> <new id> <status>", then the path.
    const raw = list(git(["diff-tree", "-r", "-z", "--raw", "--no-renames", "--no-abbrev", input.base, tree]));
    if (raw.length === 0) return no("empty-patch");
    if (raw.length / 2 > refused.maxFiles) return no("file-count");
    const files: GateFile[] = [];
    const deleted = new Set<string>();
    for (let i = 0; i < raw.length; i += 2) {
      const [oldMode, newMode, , newId] = raw[i]!.slice(1).split(" ") as [string, string, string, string];
      const path = raw[i + 1]!;
      const problem = pathProblem(path);
      if (problem !== null) return no(problem);
      const keepsExecutable = newMode === "100755" && oldMode === "100755";
      if (newMode !== "100644" && newMode !== "000000" && !keepsExecutable) return no("mode");
      if (newMode !== "000000") {
        const blob = git(["cat-file", "blob", newId]);
        try { utf8.decode(blob); } catch { return no("binary"); }
        if (blob.includes(0)) return no("binary");
      }
      files.push({ path, isNew: oldMode === "000000" });
      if (newMode === "000000") deleted.add(path);
    }
    if (caseClash([...names(input.base), ...names(tree)])) return no("case-clash");

    // A name that holds the listed one counts, because "bun test a/b.test.ts" also runs x/a/b.test.ts,
    // and a test file can end the whole run with success. A file that comes or goes can change which file an import loads.
    const touchesCheck = (path: string, comesOrGoes: boolean) => input.checkFiles.some((c) => path.includes(c) || path.toLowerCase().includes(snapshotOf(c)) || (comesOrGoes && standsIn(path.toLowerCase(), c.toLowerCase())));
    const round = list(git(["diff-tree", "-r", "-z", "--name-status", "--no-renames", input.onto, tree]));
    for (let i = 0; i < round.length; i += 2) if (touchesCheck(round[i + 1]!, round[i] !== "M")) return no("check-file-changed");
    // An earlier round had other check files, so what it changed is judged against these too. Only a file listed by its
    // own name may come from there. A folder entry does not count, because nobody who wrote it saw what the worker put there.
    if (files.some((f) => !input.checkFiles.includes(f.path) && touchesCheck(f.path, f.isNew || deleted.has(f.path)))) return no("check-file-changed");

    const diff = (context: string) => git(["diff-tree", "-r", "-p", context, "--text", "--no-renames", "--no-color", "--no-ext-diff", "--no-textconv", input.base, tree]);
    const diffBytes = diff("-U3").length;
    if (diffBytes > input.maxDiffBytes) return no("diff-size");
    for (const line of addedLines(loose.decode(diff("-U0")))) if (hasHiddenCharacter(line)) return no("hidden-character");
    return { ok: true, tree, files, diffBytes };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
