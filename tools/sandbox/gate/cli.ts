// The gate in a process of its own. Run as a script, it is the process that touches the patch: one JSON line with a
// GateInput on stdin, then the patch, and one GateResult on stdout. runGateChild is the caller's side.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { hasRepeatedKey, isRecord } from "../json";
import { GATE_CODES, pathProblem, runGate, type GateFile, type GateInput, type GateResult } from "./gate";
import refused from "./refused.json";

// Room for about 300 check files with names of 200 characters, and an end to a first line that never ends.
const HEADER_BYTES = 65_536;
// The longest true answer, 100 files with names of 200 characters, has about 23 KB. More would only fill the caller's memory.
const ANSWER_BYTES = 1_048_576;
// A patch of 100 files and 500 KB took just over a second on Windows. The rest is room for a slow machine, not for a git that hangs.
const LIMIT_MS = 60_000;

const isId = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f]{40}$/.test(v);
const isCount = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) > 0;
const isText = (v: unknown): v is string => typeof v === "string" && v !== "";

// The object in raw, when it has exactly these keys, each once.
function exactObject(raw: string, keys: readonly string[]): Record<string, unknown> | null {
  let v: unknown;
  try { v = JSON.parse(raw); } catch { return null; }
  return hasKeys(v, keys) && !hasRepeatedKey(raw, v) ? v : null;
}
function hasKeys(v: unknown, keys: readonly string[]): v is Record<string, unknown> {
  return isRecord(v) && Object.keys(v).length === keys.length && keys.every((k) => Object.hasOwn(v, k));
}

function parseInput(raw: string): GateInput {
  const v = exactObject(raw, ["gitDir", "onto", "base", "maxDiffBytes", "checkFiles"]);
  if (v === null) throw new Error("the first line is not a gate input");
  const { gitDir, onto, base, maxDiffBytes, checkFiles } = v;
  if (!isText(gitDir) || !isAbsolute(gitDir)) throw new Error("gitDir");
  if (!isId(onto) || !isId(base)) throw new Error("onto or base");
  if (!isCount(maxDiffBytes)) throw new Error("maxDiffBytes");
  // With no check file named, nothing would be protected.
  if (!Array.isArray(checkFiles) || checkFiles.length === 0 || !checkFiles.every(isText)) throw new Error("checkFiles");
  return { gitDir, onto, base, maxDiffBytes, checkFiles };
}

async function readRequest(stdin: ReadableStream<Uint8Array>): Promise<{ input: GateInput; patch: Uint8Array }> {
  let input: GateInput | null = null;
  let parts: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of stdin) {
    parts.push(chunk);
    size += chunk.length;
    if (input === null) {
      const held = Buffer.concat(parts);
      const end = held.indexOf(0x0a);
      if (end > HEADER_BYTES || (end === -1 && held.length > HEADER_BYTES)) throw new Error("the first line is too long");
      if (end === -1) continue;
      input = parseInput(new TextDecoder("utf-8", { fatal: true }).decode(held.subarray(0, end)));
      parts = [held.subarray(end + 1)];
      size = parts[0]!.length;
    }
    if (size > input.maxDiffBytes) break; // Enough for runGate to refuse it by size. The rest is never read.
  }
  if (input === null) throw new Error("no first line");
  return { input, patch: Buffer.concat(parts) };
}

function parseResult(raw: string, input: GateInput): GateResult | null {
  const no = exactObject(raw, ["ok", "code"]);
  if (no !== null) {
    const code = GATE_CODES.find((c) => c === no.code);
    return no.ok === false && code !== undefined ? { ok: false, code } : null;
  }
  const yes = exactObject(raw, ["ok", "tree", "files", "diffBytes"]);
  if (yes === null || yes.ok !== true || !isId(yes.tree)) return null;
  if (!isCount(yes.diffBytes) || yes.diffBytes > input.maxDiffBytes) return null;
  if (!Array.isArray(yes.files) || yes.files.length === 0 || yes.files.length > refused.maxFiles) return null;
  const files: GateFile[] = [];
  for (const f of yes.files) {
    if (!hasKeys(f, ["path", "isNew"]) || !isText(f.path) || pathProblem(f.path) !== null || typeof f.isNew !== "boolean") return null;
    files.push({ path: f.path, isNew: f.isNew });
  }
  return { ok: true, tree: yes.tree, files, diffBytes: yes.diffBytes };
}

export function runGateChild(input: GateInput, patch: Uint8Array): Promise<GateResult> {
  return askGate([process.execPath, import.meta.path], input, patch, LIMIT_MS);
}

// Exported for the tests, which put another command in the child's place.
export async function askGate(command: string[], input: GateInput, patch: Uint8Array, limitMs: number): Promise<GateResult> {
  // An empty folder, because Bun loads .env and bunfig.toml from the one it starts in. It is also the child's
  // temporary folder, so what a stopped child leaves goes with it.
  const dir = mkdtempSync(join(tmpdir(), "sandbox-gate-child-"));
  try {
    const child = Bun.spawn(command, {
      cwd: dir,
      // Named one by one, so the child does not inherit a token. That is all the separation there is: it runs as the same
      // user, so code that a patch got to run in git could still read this process or a stored login. See the README.
      env: { PATH: process.env.PATH ?? "", SYSTEMROOT: process.env.SYSTEMROOT ?? "", TMPDIR: dir, TEMP: dir, TMP: dir },
      stdin: Buffer.concat([Buffer.from(`${JSON.stringify(input)}\n`), patch]),
      stdout: "pipe", stderr: "ignore",
      timeout: limitMs, killSignal: "SIGKILL", maxBuffer: ANSWER_BYTES,
    });
    const [raw, exit] = await Promise.all([new Response(child.stdout).text(), child.exited]);
    const result = exit === 0 ? parseResult(raw, input) : null;
    return result ?? { ok: false, code: "patch-unreadable" };
  } finally {
    // On Windows a git that outlives a stopped child holds the folder for a moment. The answer matters more than the folder.
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch {}
  }
}

if (import.meta.main) {
  try {
    const { input, patch } = await readRequest(Bun.stdin.stream());
    await Bun.write(Bun.stdout, `${JSON.stringify(runGate(input, patch))}\n`);
    process.exit(0); // Input past the limit may still be waiting, and nobody will read it.
  } catch (error) {
    console.error(error instanceof Error ? error.message : "unknown error");
    process.exit(1);
  }
}
