// What has to hold before the runner does anything: which variables a child may see, where it runs from, which
// commit it is, and where the operator's files may lie. This repository's own are childEnv's
// extra, toolState's note, plain, searched and requireCurrentCheckout. The rest is copied from agent-harness-core, TOKEN_RE at
// bb50244ced89f4c20fc330210d4b18eb76c03171 and everything else at 69bccf89127916a7d2ab094b197104388307d6c0. Above each
// part stands the file it came from. A refusal there with a text of its own is a code here, and a comment says where
// a check is stricter than its source.
import { closeSync, existsSync, fstatSync, lstatSync, openSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { SandboxRefusal } from "./errors";
import { stripHidden } from "./gate/gate";
import { hasRepeatedKey } from "./json";

// From tools/pr-review/child-env.ts.
// What a program needs to start, and the profile variables it finds its own settings through. None
// of these holds a secret. Every name is uppercase, which childEnv() relies on.
const KEPT: readonly string[] = [
  "PATH", "PATHEXT", "SYSTEMROOT", "SYSTEMDRIVE", "WINDIR", "COMSPEC",
  "TEMP", "TMP", "TMPDIR",
  "HOME", "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "APPDATA", "LOCALAPPDATA",
  "PROGRAMDATA", "PROGRAMFILES", "PROGRAMFILES(X86)",
  "LANG", "LC_ALL", "LC_CTYPE", "TERM",
  "CLAUDE_CONFIG_DIR", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME",
  "USER", "LOGNAME", "OS", "PROCESSOR_ARCHITECTURE", "NUMBER_OF_PROCESSORS",
];

// Names match whatever their case, because Windows treats them so, and the parent's spelling is kept.
// When two names differ only in case, the listed spelling wins, or the first when neither is listed.
// Windows would read both as one variable, so passing both would leave the child's value to chance,
// and the listed one is what a program that reads the variable by name asks for.
// extra is passed as it is, so a credential reaches a child only where a caller names it.
export function childEnv(parent: Record<string, string | undefined>, extra: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {};
  const names = Object.keys(parent);
  for (const listed of KEPT) {
    const spellings = names.filter((name) => name.toUpperCase() === listed && parent[name] !== undefined);
    const name = spellings.includes(listed) ? listed : spellings[0];
    const value = name === undefined ? undefined : parent[name];
    if (name !== undefined && value !== undefined) env[name] = value;
  }
  for (const [name, value] of Object.entries(extra)) {
    // The parent's Path and an extra PATH are one variable on Windows, and only one of them may be passed.
    for (const kept of Object.keys(env)) if (kept.toUpperCase() === name.toUpperCase()) delete env[kept];
    env[name] = value;
  }
  return env;
}

// Set, this makes Bun print the headers of every request to stderr, the Authorization header included. So
// every command that sends a credential calls this before it reads one.
// Bun ignores some values, "false" among them, but which ones is Bun's to change, so any value refuses, an
// empty one included, and so does any letter case, which Windows ignores.
const VERBOSE_FETCH = "BUN_CONFIG_VERBOSE_FETCH";

export function requireQuietFetch(env: Record<string, string | undefined> = process.env): void {
  // Asked by its exact name as well: process.env does not list this one when the process itself set it.
  if (env[VERBOSE_FETCH] !== undefined || Object.keys(env).some((name) => name.toUpperCase() === VERBOSE_FETCH && env[name] !== undefined)) {
    throw new SandboxRefusal("usage");
  }
}

// From tools/pr-review/cli.ts.
// BUN-CWD (R11-1): a worktree's checkout lives under a parent clone (`.claude/worktrees/`), and Bun
// auto-loads whatever bunfig.toml or .env* file sits in that parent's root when it is started there.
// Bun reads only the literal cwd, never an ancestor (live capture, 2026-09-11 and reviewer
// confirmation, 2026-09-13), so refusing whenever the cwd itself holds one of those files closes
// every such case with one readdir. A cwd that cannot be listed (removed, permission denied) refuses
// too: this function only ever reports a cwd as safe when it can prove nothing is there. Letter case
// is ignored, because Windows and macOS open BUNFIG.TOML and .ENV under the lowercase names Bun asks
// for.
export function cwdHasAutoloadFile(cwd: string): boolean {
  let entries: string[];
  try {
    entries = readdirSync(cwd);
  } catch {
    return true;
  }
  return entries.some((entry) => {
    const name = entry.toLowerCase();
    return name === "bunfig.toml" || name.startsWith(".env");
  });
}

// From tools/pr-review/outside-checkout.ts.
// The path check for every operator-only file or directory (#146). Those hold private repository
// names, so they live outside every checkout: one `git add -A` in a checkout of this public
// repository would publish them. Every ancestor of the real path is checked for a .git entry, file
// or directory, which also covers a worktree's parent clone. Anything that cannot be checked refuses.
//
// A reason is a phrase the caller puts its own noun in front of ("the hub config file is a symbolic
// link"). It never carries the path, which holds the workstation username.

// A test seam. No caller passes it outside a test.
export interface PolicyFsOps {
  lstatSync: (path: string) => { isSymbolicLink(): boolean; isFile(): boolean; isDirectory(): boolean };
  realpathSync: (path: string) => string;
}

const REAL_FS: PolicyFsOps = { lstatSync, realpathSync: (path) => realpathSync.native(path) };

function isMissing(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

export function checkOutsideCheckout(
  path: string,
  kind: "file" | "dir",
  fs: Partial<PolicyFsOps> = {},
): { ok: true; real: string } | { ok: false; reason: string } {
  const ops: PolicyFsOps = { ...REAL_FS, ...fs };
  if (typeof path !== "string" || !isAbsolute(path)) return { ok: false, reason: "must be named by an absolute path" };

  let stat: ReturnType<PolicyFsOps["lstatSync"]>;
  try {
    stat = ops.lstatSync(path);
  } catch {
    return { ok: false, reason: "cannot be read" };
  }
  if (stat.isSymbolicLink()) return { ok: false, reason: "is a symbolic link" };
  if (kind === "file" && !stat.isFile()) return { ok: false, reason: "is not a regular file" };
  if (kind === "dir" && !stat.isDirectory()) return { ok: false, reason: "is not a directory" };

  let real: string;
  try {
    real = ops.realpathSync(path);
  } catch {
    return { ok: false, reason: "has a real path that cannot be resolved" };
  }
  // A directory can be a checkout's own root, so its search starts at itself.
  for (let dir = kind === "dir" ? real : dirname(real); ; ) {
    try {
      ops.lstatSync(join(dir, ".git"));
      return { ok: false, reason: "sits inside a git checkout and must move outside every checkout" };
    } catch (error) {
      if (!isMissing(error)) return { ok: false, reason: "cannot be checked, because a directory above it cannot be searched for a git checkout" };
    }
    const parent = dirname(dir);
    if (parent === dir) return { ok: true, real };
    dir = parent;
  }
}

// From tools/pr-review/premerge.ts.
// Zero-width and directional characters are stripped before matching, so a term split by one still
// matches the way it renders.
function normalizeForMatch(text: string): string {
  return stripHidden(text).toLowerCase();
}

export function containsTerm(text: string, term: string): boolean {
  return normalizeForMatch(text).includes(normalizeForMatch(term));
}

// From core/claude/hooks/pre-commit, lines 305 to 309, at bb50244ced89f4c20fc330210d4b18eb76c03171. The one token that
// hook allows, an example key from AWS's documentation, is refused here.
const TOKEN_RE = new RegExp([
  /gh[pousr]_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{60,}|(AKIA|ASIA)[0-9A-Z]{16}/,
  /xox[baprs]-[A-Za-z0-9-]{10,}|sk-ant-[A-Za-z0-9_-]{20,}|sk-(proj|svcacct|admin)-[A-Za-z0-9_-]{20,}/,
  /AIza[0-9A-Za-z_-]{35}|(sk|rk)_live_[0-9A-Za-z]{24,}|npm_[A-Za-z0-9]{36}|ops_eyJ[A-Za-z0-9+\/=_-]{20,}/,
  /-----BEGIN ([A-Z0-9]+ )*PRIVATE KEY( BLOCK)?-----\r?$/,
  /-----BEGIN ([A-Z0-9]+ )*PRIVATE KEY( BLOCK)?-----\\n[A-Za-z0-9+\/=]{20,}/,
].map((part) => part.source).join("|"), "m");
export const holdsToken = (text: string): boolean => TOKEN_RE.test(stripHidden(text));

// Of this repository. The text with one plain blank for any white space, wide letters made plain and hidden characters gone. A line
// break of any kind counts as white space, also one that stripHidden would take out, and the next line character does too.
export const plain = (text: string) => stripHidden(text.normalize("NFKC").replace(/[\s\x85]/g, " ")).replace(/ +/g, " ").trim();
// The forms in which a text is searched for terms and tokens, and in which a listed term is looked for. The last one is for a
// word split by a character that counts as white space and does not show.
export const searched = (text: string) => [text, plain(text), plain(stripHidden(text))];

export type TermsLoad = { ok: true; terms: string[] } | { ok: false; reason: string };

const MAX_TERMS_FILE_BYTES = 64 * 1024;

// The operator's personal-term list, in the shape the personal-term gate reads ({"terms": [...]},
// with other keys ignored). It must sit outside every git
// checkout, so a `git add -A` can never publish it. Reasons name neither the path nor any term.
export function loadTerms(path: string): TermsLoad {
  const location = checkOutsideCheckout(path, "file");
  if (!location.ok) return { ok: false, reason: `the term file ${location.reason}` };

  let raw: string;
  let parsed: unknown;
  let repeatsKey: boolean;
  try {
    let fd: number;
    try {
      fd = openSync(location.real, "r");
    } catch (error) {
      // A directory fails to open on some platforms. The fstat check below covers the rest.
      if ((error as NodeJS.ErrnoException)?.code === "EISDIR") return { ok: false, reason: "the term file is not a regular file" };
      throw error;
    }
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile()) return { ok: false, reason: "the term file is not a regular file" };
      if (stat.size > MAX_TERMS_FILE_BYTES) return { ok: false, reason: "the term file is too large" };
      // Not in the source: a list saved in another encoding refuses. Read leniently, its letters outside ASCII become
      // replacement characters, and a term that holds one matches nothing. A byte-order mark still refuses, as JSON.
      raw = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(readFileSync(fd));
    } finally {
      closeSync(fd);
    }
    if (Buffer.byteLength(raw, "utf8") > MAX_TERMS_FILE_BYTES) return { ok: false, reason: "the term file is too large" };
    parsed = JSON.parse(raw);
    // In here because it walks the parsed value, and nesting deep enough overflows the stack.
    repeatsKey = hasRepeatedKey(raw, parsed);
  } catch {
    return { ok: false, reason: "the term file cannot be read as JSON in UTF-8" };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return { ok: false, reason: "the term file is not a JSON object" };
  // JSON.parse keeps the last of two "terms" lists, and the first would go unchecked.
  if (repeatsKey) return { ok: false, reason: "the term file repeats a key" };
  const list = (parsed as Record<string, unknown>).terms;
  if (!Array.isArray(list)) return { ok: false, reason: 'the term file has no "terms" array' };
  if (list.length === 0) return { ok: false, reason: "the term list is empty, and a list naming nothing checks nothing" };
  const terms: string[] = [];
  for (const entry of list) {
    if (typeof entry !== "string") return { ok: false, reason: "the term list holds a non-string entry" };
    const term = entry.trim();
    if (normalizeForMatch(term) === "") return { ok: false, reason: "the term list holds a blank entry, which would match everything" };
    terms.push(term);
  }
  return { ok: true, terms };
}

// From tools/pr-review/types.ts.
const SHA_RE = /^[0-9a-f]{40}$/;
const REPO_PART_RE = /^[A-Za-z0-9._-]+$/;

// Validates a GitHub "owner/name" repository identifier and splits it. Returns null for anything
// that is not exactly two REPO_PART_RE segments, or where either segment is "." or "..": both
// characters are inside REPO_PART_RE's class, so they need a check of their own.
function parseRepo(repo: string): { owner: string; name: string } | null {
  const parts = repo.split("/");
  if (parts.length !== 2) return null;
  const [owner, name] = parts as [string, string];
  if (!REPO_PART_RE.test(owner) || !REPO_PART_RE.test(name)) return null;
  if (owner === "." || owner === ".." || name === "." || name === "..") return null;
  return { owner, name };
}

// From tools/publish/review-merge.ts.
// owner/name of a GitHub remote URL, or null for anything else. The host is anchored to the start
// of the URL, so notgithub.com and a github.com path segment on another host do not match.
export function remoteRepo(url: string): string | null {
  const match = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([^/\s]+\/[^/\s]+?)(?:\.git)?\/?$/i.exec(url.trim());
  return match !== null && parseRepo(match[1]!) !== null ? match[1]! : null;
}

export function remoteMatches(url: string, repo: string): boolean {
  return remoteRepo(url)?.toLowerCase() === repo.toLowerCase();
}

// From tools/pr-review/tool-state.ts.
// git ls-files -v tags every entry with a letter: uppercase for the normal states (H cached, S
// skip-worktree, M unmerged, R removed, C changed, K to-be-killed), lowercase for the
// assume-unchanged twin of whichever tag would otherwise apply. So any lowercase letter, or the
// uppercase S that has no assume-unchanged twin of its own, means the index is hiding a working-tree
// difference status --porcelain will never report (A8.5).
const HIDDEN_INDEX_TAG_RE = /^[a-zS]/;

// A git error fails closed on both fields: an unreadable revision throws, and a status or ls-files
// read that cannot be read counts as dirty.
// parentEnv is all a git child gets, beside the variable set here. childEnv() keeps no variable that points git at another repository.
// note gets a line for each look that fails: which one and how git ended, and nothing that git printed.
export function toolState(root: string, parentEnv: Record<string, string>, note: (what: string) => void = () => {}): { revision: string; dirty: boolean } {
  const fails = (look: string, end: { exitCode: number | null; signalCode?: string }, found: boolean): boolean => {
    const ended = end.exitCode !== 0;
    if (ended || found) note(`the look at a checkout: git ${look} ${ended ? `ended with ${end.signalCode ?? `exit ${end.exitCode}`}` : "found something"}`);
    return ended || found;
  };
  // Not in the source: a replace object would let the files of another commit read as this one, as in gate/gate.ts.
  // One that is cut off has no exit code, which is a failed look like any other.
  const options = { env: { ...parentEnv, GIT_NO_REPLACE_OBJECTS: "1" }, stdout: "pipe", stderr: "pipe", timeout: GIT_LIMIT_MS } as const;
  const rev = Bun.spawnSync(["git", "-C", root, "rev-parse", "HEAD"], options);
  const revision = rev.stdout.toString().trim();
  if (fails("rev-parse", rev, !SHA_RE.test(revision))) throw new SandboxRefusal("tool-stale");

  // The whole working tree, untracked files included, not only this tool's folder: a checkout carrying
  // anyone's uncommitted edits cannot run (coordinator ruling, 2026-09-11). --untracked-files=all
  // and --ignore-submodules=none override a repo or global status.showUntrackedFiles=no or a
  // submodule.*.ignore setting that would otherwise hide a real change from this check (A8.5).
  const status = Bun.spawnSync(
    ["git", "-C", root, "status", "--porcelain", "--untracked-files=all", "--ignore-submodules=none"],
    options,
  );
  const statusDirty = fails("status", status, status.stdout.toString().trim() !== "");

  // status --porcelain says nothing about a tracked file the index itself marks assume-unchanged or
  // skip-worktree: git treats those as unchanged by definition, so a real edit underneath one is
  // invisible to the check above (A8.5).
  const lsFiles = Bun.spawnSync(["git", "-C", root, "ls-files", "-v"], options);
  const hiddenIndexBits = fails("ls-files -v", lsFiles, lsFiles.stdout.toString().split(/\r?\n/).some((line) => HIDDEN_INDEX_TAG_RE.test(line)));

  // status also leaves out a file ignored by a rule that no commit holds: .git/info/exclude, the user's
  // core.excludesFile, or an untracked .gitignore that ignores itself. Bun loads an untracked frames.tsx
  // in place of frames.ts, so such a file can be code this process runs. This listing obeys the root
  // .gitignore alone, whose own edits the two checks above report.
  const exclude = existsSync(join(root, ".gitignore")) ? ["--exclude-from=.gitignore"] : [];
  const others = Bun.spawnSync(["git", "-C", root, "ls-files", "--others", ...exclude], options);
  const locallyIgnored = fails("ls-files --others", others, others.stdout.toString().trim() !== "");

  return { revision, dirty: statusDirty || hiddenIndexBits || locallyIgnored };
}

const GIT_LIMIT_MS = 60_000;

// The commit of a clean checkout of repo that stands at the head of its default branch, or a refusal. The remote is
// asked each time, because the checkout's own copy of the head is as old as its last fetch. It is public, so git gets
// no credential helper and may not prompt.
export function requireCurrentCheckout(root: string, repo: string, env: Record<string, string>): string {
  const git = (...args: string[]) =>
    Bun.spawnSync(["git", "-c", "credential.helper=", "-C", root, ...args], { env: { ...env, GIT_TERMINAL_PROMPT: "0" }, stdout: "pipe", stderr: "pipe", timeout: GIT_LIMIT_MS });
  const { revision, dirty } = toolState(root, env);
  const origin = git("remote", "get-url", "origin");
  if (dirty || origin.exitCode !== 0 || !remoteMatches(origin.stdout.toString(), repo)) throw new SandboxRefusal("tool-stale");
  // Asking for HEAD also lists every branch whose last part is HEAD, so the whole line is compared.
  const head = git("ls-remote", "origin", "HEAD");
  if (head.exitCode !== 0 || !head.stdout.toString().split("\n").includes(`${revision}\tHEAD`)) throw new SandboxRefusal("tool-stale");
  return revision;
}
