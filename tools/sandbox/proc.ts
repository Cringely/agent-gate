// Runs one child to its end, with a limit on its time and on what it may print. Follows spawnBounded in
// tools/pr-review/hub.ts and killProcessTree in tools/pr-review/runner.ts of agent-harness-core at
// 69bccf89127916a7d2ab094b197104388307d6c0, with bytes in place of text and limits per call.
import { childEnv } from "./guard";

const KILL_LIMIT_MS = 5000;

export interface ProcEnd { code: number | null; stdout: Uint8Array; stderr: Uint8Array; failure: "timeout" | "output" | "spawn" | null }
const failed = (failure: ProcEnd["failure"]): ProcEnd => ({ code: null, stdout: new Uint8Array(), stderr: new Uint8Array(), failure });

// maxBytes holds for each of the two streams, so a warning on stderr cannot push a file of exactly the allowed size
// over the limit. When a limit is passed, the child is killed with everything it started, and what it printed is
// dropped, because half a file or half an answer must not be taken for a whole one. A process it leaves behind that
// holds its output open counts as running. env is what the child gets, except that Windows adds PATH, USERNAME and a
// few more names of that kind from this process when they are missing.
export async function runBounded(
  cmd: readonly string[],
  { cwd, env, stdin, timeoutMs, maxBytes }: { cwd: string; env: Record<string, string>; stdin?: Uint8Array; timeoutMs: number; maxBytes: number },
): Promise<ProcEnd> {
  let child;
  try {
    // Its own process group on POSIX, which is what killProcessTree() signals.
    child = Bun.spawn([...cmd], { cwd, env, stdin: stdin ?? "ignore", stdout: "pipe", stderr: "pipe", detached: process.platform !== "win32" });
  } catch {
    return failed("spawn");
  }
  const readers = [child.stdout.getReader(), child.stderr.getReader()];
  const finished = Promise.all([child.exited, ...readers.map((reader) => readUpTo(reader, maxBytes))]);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<"timeout">((resolve) => { timer = setTimeout(() => resolve("timeout"), timeoutMs); });
  try {
    // A stream that cannot be read to its end is as unusable as one that is too long.
    const end = await Promise.race([finished.catch(() => "output" as const), late]);
    if (typeof end !== "string") {
      const [code, stdout, stderr] = end as [number, Uint8Array, Uint8Array];
      return { code, stdout, stderr, failure: null };
    }
    killProcessTree(child.pid);
    // Should taskkill be missing, at least the child itself ends here.
    child.kill("SIGKILL");
    // It can take a while to go, or for good when the system does not let go of it, and the caller holds a lock.
    clearTimeout(timer);
    await Promise.race([child.exited, new Promise((resolve) => { timer = setTimeout(resolve, KILL_LIMIT_MS); })]);
    child.unref();
    // A survivor may still hold the output open, and a pending read would keep this process from ending.
    for (const reader of readers) reader.cancel().catch(() => {});
    return failed(end);
  } finally {
    clearTimeout(timer);
  }
}

async function readUpTo(reader: ReadableStreamDefaultReader<Uint8Array>, maxBytes: number): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return new Uint8Array(Buffer.concat(chunks));
    size += value.length;
    if (size > maxBytes) throw new Error("the child printed too much");
    chunks.push(value);
  }
}

// The processes a process started, theirs included, parents first. POSIX only. One whose own parent has
// already exited is not found. An empty list when ps is missing, as in some small container images.
function descendantsOf(pid: number): number[] {
  const children = new Map<number, number[]>();
  try {
    const listed = Bun.spawnSync(["ps", "-A", "-o", "pid=,ppid="], { env: childEnv(process.env), stdout: "pipe", stderr: "ignore", timeout: KILL_LIMIT_MS });
    for (const line of listed.stdout.toString().split("\n")) {
      const [child, parent] = line.trim().split(/\s+/).map(Number);
      if (child && parent) children.set(parent, [...(children.get(parent) ?? []), child]);
    }
  } catch {
    return [];
  }
  const found = [...(children.get(pid) ?? [])];
  // The list grows while it is walked, until no process on it has children.
  for (const next of found) found.push(...(children.get(next) ?? []));
  return found;
}

// Best-effort process-tree cleanup. On POSIX the child leads its own process group. A negative pid
// signals the whole group, and the group id stays valid as long as any member is alive, even after
// the leader itself has already exited, which is exactly what a descendant holding a pipe open
// produces. A descendant can lead a group of its own, so the descendants are listed first and each
// one's group is signaled as well (#146). On win32, taskkill's /T walks the process tree by the
// target's recorded parent link, but only for a PID still alive: a process that has already exited by
// the time the deadline fires leaves any descendant it spawned unreachable by this call. Either way,
// the race in runBounded() is what bounds the wait. This call only decides whether the descendant is
// still running afterward.
function killProcessTree(pid: number): void {
  if (process.platform === "win32") {
    try {
      Bun.spawnSync(["taskkill", "/PID", String(pid), "/T", "/F"], { env: childEnv(process.env), stdout: "ignore", stderr: "ignore", timeout: KILL_LIMIT_MS });
    } catch {
      // taskkill missing or unreachable. Nothing more to try.
    }
  } else {
    for (const target of [pid, ...descendantsOf(pid)].flatMap((id) => [-id, id])) {
      try {
        process.kill(target, "SIGKILL");
      } catch {
        // ESRCH: no such process, or a group with no living members.
      }
    }
  }
}
