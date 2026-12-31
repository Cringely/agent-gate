// What the runner remembers between commands: the current run, the failures in a row and its pull requests. One JSON
// file in the operator's state folder. The lock and the write follow agent-harness-core's tools/pr-review/hub-store.ts.
// There is no init command, unlike there. A missing store is a new one only while no run has left a folder.
import { closeSync, fsyncSync, lstatSync, openSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CODES, type Code } from "./codes";
import { SandboxError, SandboxRefusal } from "./errors";
import { checkOutsideCheckout } from "./guard";
import { hasShape, isRecord, isWhole, parseStrict, type Test } from "./json";
import { RUN_STATES, type RunState } from "./states";

export interface RunRecord {
  id: string; task: string; state: RunState; code: Code; base: string; onto: string; branch: string;
  pr: number | null; tree: string | null; commit: string | null; startedAt: string;
  checkBefore: "pass" | "fail" | null; resetOk: boolean | null;
  leaseOpened: boolean;                                                                      // set by start right before its job, and it stays
  lease: { succeeded: number; refused: number; spentCents: number } | null;                  // kept by collect, null when the broker no longer knew
  gate: { changed: number; added: number; diffBytes: number; paths: string[] } | null;       // kept by publish, paths without new files
}
export interface PullRecord { task: string; branch: string; base: string; head: string }
export interface StoreData { version: 1; run: RunRecord | null; failedInARow: number; pulls: Record<string, PullRecord> }

const STORE_FILE = "store.json", LOCK_FILE = "store.lock";

const oneOf = (...allowed: readonly unknown[]): Test => (value) => allowed.includes(value);
const matching = (pattern: RegExp): Test => (value) => typeof value === "string" && pattern.test(value);
const orNull = (test: Test): Test => (value) => value === null || test(value);
const object = (shape: Record<string, Test>): Test => (value) => hasShape(value, shape);

const isCommit = matching(/^[0-9a-f]{40}$/);
const isTask = matching(/^[a-z0-9-]{1,40}$/);
// The only form start makes. publish pushes to this name, so no other branch may ever stand here.
const isBranch = matching(/^sandbox\/[a-z0-9-]{1,40}-[0-9a-f]{12}$/);
const isUtcTime: Test = (value) => typeof value === "string" && !Number.isNaN(Date.parse(value)) && new Date(value).toISOString() === value;

const isRun = object({
  id: matching(/^[0-9a-f]{12}$/), task: isTask,
  // "none" means that there is no run, so no run is stored with it. start would go ahead over one.
  state: oneOf(...RUN_STATES.filter((state) => state !== "none")),
  code: oneOf(...CODES), base: isCommit, onto: isCommit, branch: isBranch,
  pr: orNull((value) => isWhole(value) && value !== 0), tree: orNull(isCommit), commit: orNull(isCommit), startedAt: isUtcTime,
  checkBefore: oneOf("pass", "fail", null), resetOk: oneOf(true, false, null), leaseOpened: oneOf(true, false),
  lease: orNull(object({ succeeded: isWhole, refused: isWhole, spentCents: isWhole })),
  gate: orNull(object({ changed: isWhole, added: isWhole, diffBytes: isWhole, paths: (value) => Array.isArray(value) && value.every((path) => typeof path === "string") })),
} satisfies Record<keyof RunRecord, Test>);
const isPull = object({ task: isTask, branch: isBranch, base: isCommit, head: isCommit } satisfies Record<keyof PullRecord, Test>);
const isStore = object({
  version: oneOf(1), run: orNull(isRun), failedInARow: isWhole,
  pulls: (value) => isRecord(value) && Object.entries(value).every(([number, pull]) => /^[1-9][0-9]{0,15}$/.test(number) && isPull(pull)),
} satisfies Record<keyof StoreData, Test>);

const broken = (what: string) => new SandboxError("internal", `the store ${what}`);

function parseStore(bytes: Uint8Array): StoreData {
  try {
    const value = parseStrict(bytes);
    if (isStore(value)) return value as StoreData;
  } catch {}
  throw broken("does not hold what it should");
}

function hasRuns(dir: string): boolean {
  try {
    return readdirSync(join(dir, "runs")).length > 0;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw broken("cannot tell whether there are runs");
  }
}

function readStore(dir: string): StoreData {
  const file = join(dir, STORE_FILE);
  try {
    // lstat, so that a link to nowhere counts as a store that is there.
    lstatSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw broken("file cannot be checked");
    // Taken for an empty one, a store that somebody deleted would set the count of failed runs back without a word.
    if (hasRuns(dir)) throw broken("file is gone, and there are runs");
    return { version: 1, run: null, failedInARow: 0, pulls: {} };
  }
  const place = checkOutsideCheckout(file, "file");
  if (!place.ok) throw broken(`file ${place.reason}`);
  let bytes: Uint8Array;
  try {
    bytes = readFileSync(place.real);
  } catch {
    throw broken("file cannot be read");
  }
  return parseStore(bytes);
}

function takeLock(dir: string): void {
  try {
    closeSync(openSync(join(dir, LOCK_FILE), "wx", 0o600));
  } catch (error) {
    // Held by another command, or left by one that crashed. The coordinator deletes it once no runner is alive.
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new SandboxRefusal("locked");
    throw broken("lock cannot be made");
  }
}

function releaseLock(dir: string): void {
  try {
    rmSync(join(dir, LOCK_FILE), { force: true });
  } catch {
    throw broken("lock cannot be removed");
  }
}

export class Store {
  #open = true;
  private constructor(private readonly dir: string, private data: StoreData) {}

  static open(dir: string): Store {
    const place = checkOutsideCheckout(dir, "dir");
    if (!place.ok) throw new SandboxRefusal("config-invalid");
    // Locked before the read, so that no other command can write between the two.
    takeLock(place.real);
    try {
      return new Store(place.real, readStore(place.real));
    } catch (error) {
      releaseLock(place.real);
      throw error;
    }
  }

  read(): StoreData {
    this.#requireOpen();
    return structuredClone(this.data);
  }

  // The new content replaces the old in one rename, so a crash leaves the whole old store or the whole new one. It is
  // flushed first, or a power cut could keep the rename and lose the content. The lock makes this the only writer, so
  // one fixed temp name is enough. "wx" after the removal never writes through a link left under that name.
  write(next: StoreData): void {
    this.#requireOpen();
    const bytes = new TextEncoder().encode(JSON.stringify(next));
    // Read back first, because a store that no later command can read would stop them all.
    const data = parseStore(bytes);
    const temp = join(this.dir, `${STORE_FILE}.tmp`);
    try {
      rmSync(temp, { force: true });
      const fd = openSync(temp, "wx", 0o600);
      try {
        writeFileSync(fd, bytes);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(temp, join(this.dir, STORE_FILE));
    } catch {
      throw broken("cannot be written");
    }
    this.data = data;
  }

  close(): void {
    if (!this.#open) return;
    this.#open = false;
    releaseLock(this.dir);
  }

  // After close another command may hold the lock, so a read could be stale and a write could undo that command's.
  #requireOpen(): void {
    if (!this.#open) throw broken("was used after it was closed");
  }
}
