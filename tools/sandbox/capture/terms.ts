// The operator's list of terms that may not reach this repository: how it is read and how a term is matched.
// Copied from agent-harness-core at bb50244ced89f4c20fc330210d4b18eb76c03171. Above each part stands the file it
// came from, and a comment says where a check is stricter than its source.
import { closeSync, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { hasRepeatedKey } from "../json";

// From tools/pr-review/outside-checkout.ts.
// The path check for every operator-only file or directory (#146). The one here is the term list. It
// names what must stay private, so it lives outside every checkout: one `git add -A` in a checkout of
// this public repository would publish it. Every ancestor of the real path is checked for a .git entry, file
// or directory, which also covers a worktree's parent clone. Anything that cannot be checked refuses.
//
// A reason is a phrase the caller puts its own noun in front of ("the term file is a symbolic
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

// From tools/pr-review/types.ts.
// Controls other than tab and newline, and characters that do not show or that turn the direction of the text.
const UNSAFE_CHARS = /[\u0000-\u0008\u000B-\u001F\u007F\u061C\u200B-\u200F\u2028-\u202E\u2060-\u2069\uFEFF]/g;

// From tools/pr-review/premerge.ts.
// Zero-width and directional characters are stripped before matching, so a term split by one still
// matches the way it renders.
function normalizeForMatch(text: string): string {
  return text.replace(UNSAFE_CHARS, "").toLowerCase();
}

export function containsTerm(text: string, term: string): boolean {
  return normalizeForMatch(text).includes(normalizeForMatch(term));
}

export type TermsLoad = { ok: true; terms: string[] } | { ok: false; reason: string };

const MAX_TERMS_FILE_BYTES = 64 * 1024;

// The operator's personal-term list, in the shape agent-harness-core's personal-term gate reads
// ({"terms": [...]}, with other keys ignored). It must sit outside every git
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
