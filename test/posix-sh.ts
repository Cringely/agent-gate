// The bash that tests run shell scripts with. The CI workflow's `run:` blocks run under bash, so
// bash specifically and never `sh`, which is dash on the CI runner.
//
// Not named *.test.ts on purpose: bun test's default discovery only picks up *.test.{ts,tsx,js,jsx}
// and *_test.{...}, so this file is a plain module rather than a suite.
//
// Always resolved to an absolute path, never returned as the bare string "bash": a test may spawn
// with a child PATH of its own, and a bare name would then resolve against that. On Unix and on Git
// Bash it resolves off the ambient PATH. Where a Windows session has none there, fall back to the one
// git ships, located from `git --exec-path` rather than a hardcoded Program Files path so it survives
// a non-default install.

import { existsSync } from "node:fs";
import { join } from "node:path";

let cachedBash: string | undefined;

export function posixBash(): string {
  if (cachedBash) return cachedBash;
  try {
    // Bun signals a missing binary by throwing on some platforms and by returning
    // success:false on others, so check both.
    const probe = Bun.spawnSync(["bash", "-c", "exit 0"], { stdout: "ignore", stderr: "ignore" });
    const resolved = probe.success && Bun.which("bash");
    if (resolved) return (cachedBash = resolved);
  } catch {
    // not on PATH; fall through to git's copy
  }
  const out = Bun.spawnSync(["git", "--exec-path"], { stdout: "pipe", stderr: "pipe" });
  const execPath = new TextDecoder().decode(out.stdout).trim();
  const root = execPath.replace(/[\\/](?:mingw\d*|usr|clang\d*)[\\/]libexec[\\/]git-core[\\/]?$/i, "");
  const candidate = join(root, "usr", "bin", "bash.exe");
  if (existsSync(candidate)) return (cachedBash = candidate);
  throw new Error(`no bash found: not on PATH, and no bash.exe at ${candidate} (git --exec-path was "${execPath}")`);
}
