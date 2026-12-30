import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store, type RunRecord, type StoreData } from "./store";

const ROOT = mkdtempSync(join(tmpdir(), "sandbox-store-"));
afterAll(() => rmSync(ROOT, { recursive: true, force: true }));
const folder = () => mkdtempSync(join(ROOT, "case-"));
const FILE = "store.json", LOCK = "store.lock";

const EMPTY: StoreData = { version: 1, run: null, failedInARow: 0, pulls: {} };
const run: RunRecord = {
  id: "0123456789ab", task: "harness-123", state: "collected", code: "ok", base: "a".repeat(40), onto: "b".repeat(40), branch: "sandbox/harness-123-0123456789ab",
  pr: 7, tree: "c".repeat(40), commit: "d".repeat(40), startedAt: "2026-12-29T01:02:03.004Z", checkBefore: "fail", resetOk: true, leaseOpened: true,
  lease: { succeeded: 5, refused: 0, spentCents: 42 }, gate: { changed: 1, added: 2, diffBytes: 300, paths: ["docs/a.md"] },
};
const fresh: RunRecord = { ...run, state: "starting", pr: null, tree: null, commit: null, checkBefore: null, resetOk: null, leaseOpened: false, lease: null, gate: null };
const full: StoreData = { version: 1, run, failedInARow: 2, pulls: { "7": { task: "harness-123", branch: run.branch, base: run.base, head: run.onto } } };

function using<T>(dir: string, work: (store: Store) => T): T {
  const store = Store.open(dir);
  try { return work(store); } finally { store.close(); }
}
const saved = (dir: string) => using(dir, (store) => store.read());

describe("a store", () => {
  test("that was never written reads as no run, no failures and no pulls", () => expect(saved(folder())).toEqual(EMPTY));
  test("that is gone while the folder of a run is still there refuses, and is not made anew", () => {
    const dir = folder();
    mkdirSync(join(dir, "runs"));
    expect(saved(dir)).toEqual(EMPTY);
    mkdirSync(join(dir, "runs", run.id));
    expect(() => Store.open(dir)).toThrow("internal");
    expect(readdirSync(dir)).toEqual(["runs"]);
    writeFileSync(join(dir, FILE), JSON.stringify(full));
    expect(saved(dir)).toEqual(full);
  });
  test("gives back what was written, also to the next command", () => {
    const dir = folder();
    for (const data of [full, { ...full, run: fresh }, EMPTY]) {
      expect(using(dir, (store) => { store.write(data); return store.read(); })).toEqual(data);
      expect(saved(dir)).toEqual(data);
    }
    expect(readdirSync(dir)).toEqual([FILE]);
  });
  test("is not changed by editing what read returned or what write was given", () => using(folder(), (store) => {
    const given = structuredClone(full);
    store.write(given);
    given.failedInARow = 0;
    store.read().run!.state = "published";
    expect(store.read()).toEqual(full);
  }));
  test("cannot be used after it was closed, and a second close does not take the next holder's lock", () => {
    const dir = folder(), first = Store.open(dir);
    first.close();
    using(dir, () => {
      first.close();
      expect(existsSync(join(dir, LOCK))).toBe(true);
      expect(() => first.read()).toThrow("internal");
      expect(() => first.write(EMPTY)).toThrow("internal");
    });
    expect(existsSync(join(dir, FILE))).toBe(false);
  });
});

describe("the lock", () => {
  test("a second open refuses, and works after the close", () => {
    const dir = folder();
    using(dir, () => expect(() => Store.open(dir)).toThrow("locked"));
    expect(saved(dir)).toEqual(EMPTY);
  });
  test("one left by a crash refuses until it is deleted", () => {
    const dir = folder();
    writeFileSync(join(dir, LOCK), "");
    expect(() => Store.open(dir)).toThrow("locked");
    rmSync(join(dir, LOCK));
    expect(saved(dir)).toEqual(EMPTY);
  });
});

describe("a crash while writing", () => {
  test("a half-written temp file changes nothing and does not stop the next write", () => {
    const dir = folder();
    using(dir, (store) => store.write(full));
    writeFileSync(join(dir, `${FILE}.tmp`), JSON.stringify(EMPTY).slice(0, 20));
    using(dir, (store) => {
      expect(store.read()).toEqual(full);
      store.write(EMPTY);
    });
    expect(saved(dir)).toEqual(EMPTY);
  });
  test("a write that fails leaves the file and what read returns as they were", () => {
    const dir = folder();
    using(dir, (store) => {
      store.write(full);
      mkdirSync(join(dir, `${FILE}.tmp`));
      expect(() => store.write(EMPTY)).toThrow("internal");
      expect(store.read()).toEqual(full);
    });
    expect(saved(dir)).toEqual(full);
  });
});

describe("a file that is not exactly the contract", () => {
  const change = (edit: (data: any) => void) => { const data: any = structuredClone(full); edit(data); return JSON.stringify(data); };
  const cases: [string, string | Uint8Array][] = [
    ["an unknown state", change((d) => { d.run.state = "paused"; })],
    // A stored run with this state would let start go ahead.
    ["a run in the state none", change((d) => { d.run.state = "none"; })],
    ["an unknown code", change((d) => { d.run.code = "fine"; })],
    ["an unknown key", change((d) => { d.note = "hi"; })], ["an unknown key in the run", change((d) => { d.run.note = "hi"; })], ["a missing key", change((d) => { delete d.failedInARow; })],
    ["a run that does not say whether its lease was opened", change((d) => { delete d.run.leaseOpened; })], ["a lease that is opened as text", change((d) => { d.run.leaseOpened = "no"; })],
    ["another version", change((d) => { d.version = 2; })], ["a failure count under 0", change((d) => { d.failedInARow = -1; })], ["a failure count as text", change((d) => { d.failedInARow = "2"; })],
    ["a run id that is a path", change((d) => { d.run.id = "../../../../x"; })], ["a task id that is a path", change((d) => { d.run.task = "../x"; })],
    ["a short commit", change((d) => { d.run.base = "abc"; })], ["a tree that reads as an option", change((d) => { d.run.tree = "--help"; })], ["a commit that is a branch", change((d) => { d.run.commit = "master"; })],
    ["the default branch as the run's branch", change((d) => { d.run.branch = "master"; })], ["the default branch as a pull request's branch", change((d) => { d.pulls["7"].branch = "master"; })],
    // git reads these three, and only a branch of this form may ever be pushed to.
    ["another branch under sandbox/", change((d) => { d.run.branch = "sandbox/anything"; })], ["a branch with more behind its id", change((d) => { d.pulls["7"].branch += "/x"; })],
    ["a branch that reads as an option", change((d) => { d.pulls["7"].branch = `--upload-pack=x/${run.branch}`; })], ["a parent that is no commit", change((d) => { d.run.onto = "HEAD"; })],
    ["a pull request's base that is a branch", change((d) => { d.pulls["7"].base = "master"; })], ["a pull request's head that is short", change((d) => { d.pulls["7"].head = "abc"; })],
    ["a pull request without a head", change((d) => { delete d.pulls["7"].head; })],
    ["pull request 0", change((d) => { d.run.pr = 0; })], ["a pull request that is no number", change((d) => { d.pulls.x = d.pulls["7"]; })],
    ["a time in another zone", change((d) => { d.run.startedAt = "2026-12-29T01:02:03+01:00"; })], ["no time", change((d) => { d.run.startedAt = "today"; })],
    ["part of a cent", change((d) => { d.run.lease.spentCents = 0.5; })], ["a path that is no text", change((d) => { d.run.gate.paths = [1]; })],
    ["a repeated key", `{"failedInARow":0,${JSON.stringify(full).slice(1)}`], ["half a file", JSON.stringify(full).slice(0, 50)], ["an empty file", ""], ["null", "null"], ["a list", "[]"],
    ["bytes that are not UTF-8", Buffer.concat([Buffer.from(JSON.stringify(full)), Uint8Array.of(0xff)])],
  ];
  test.each(cases)("%s refuses, leaves the file alone and takes the lock back", (_name, content) => {
    const dir = folder();
    writeFileSync(join(dir, FILE), content);
    expect(() => Store.open(dir)).toThrow("internal");
    expect(readFileSync(join(dir, FILE))).toEqual(Buffer.from(content));
    expect(readdirSync(dir)).toEqual([FILE]);
  });
  test("is never written either", () => {
    const dir = folder();
    using(dir, (store) => {
      store.write(full);
      expect(() => store.write({ ...full, run: { ...run, startedAt: undefined as any } })).toThrow("internal");
      expect(store.read()).toEqual(full);
    });
    expect(saved(dir)).toEqual(full);
  });
});

describe("the folder", () => {
  test("may not sit in a checkout, be missing or be named by a relative path", () => {
    const checkout = folder(), inside = join(checkout, "state");
    mkdirSync(join(checkout, ".git"));
    mkdirSync(inside);
    for (const dir of [checkout, inside, join(ROOT, "absent"), "state"]) expect(() => Store.open(dir)).toThrow("config-invalid");
    expect(readdirSync(inside)).toEqual([]);
  });
  test("a folder in place of the store file refuses, and is not taken for no store", () => {
    const dir = folder();
    mkdirSync(join(dir, FILE));
    expect(() => Store.open(dir)).toThrow("internal");
  });
  // Windows lets only some users make a link.
  test.skipIf(process.platform === "win32")("a store file that is a link to nowhere refuses, and is not taken for no store", () => {
    const dir = folder();
    symlinkSync(join(dir, "absent"), join(dir, FILE));
    expect(() => Store.open(dir)).toThrow("internal");
  });
});
