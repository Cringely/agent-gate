import { afterAll, expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { childEnv } from "./guard";
import { runBounded } from "./proc";

const windows = process.platform === "win32";
const DIR = mkdtempSync(join(tmpdir(), "sandbox-proc-"));
afterAll(() => rmSync(DIR, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
const base = { cwd: DIR, env: childEnv(process.env), timeoutMs: 20_000, maxBytes: 100_000 };
const bun = (code: string) => [process.execPath, "-e", code];
const EMPTY = { code: null, stdout: new Uint8Array(), stderr: new Uint8Array() };

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
async function until(what: () => boolean, ms = 10_000): Promise<boolean> {
  for (const end = performance.now() + ms; performance.now() < end; await Bun.sleep(25)) if (what()) return true;
  return what();
}

test("a child's bytes, input and exit code come through unchanged", async () => {
  const bytes = Uint8Array.from({ length: 256 }, (_, i) => i);
  const end = await runBounded(bun("await Bun.write(Bun.stdout, await Bun.stdin.bytes()); await Bun.write(Bun.stderr, 'e'); process.exit(3)"), { ...base, stdin: bytes });
  expect(end.stdout).toEqual(bytes);
  expect({ code: end.code, failure: end.failure, stderr: new TextDecoder().decode(end.stderr) }).toEqual({ code: 3, failure: null, stderr: "e" });
});
test("a child without input reads an empty one", async () => {
  const end = await runBounded(bun("console.log((await Bun.stdin.bytes()).length)"), base);
  expect(new TextDecoder().decode(end.stdout).trim()).toBe("0");
});
test("a child that never reads a large input still ends", async () => {
  expect(await runBounded(bun("process.exit(0)"), { ...base, stdin: new Uint8Array(8_000_000) })).toMatchObject({ code: 0, failure: null });
});
test("the child gets the given environment and folder, and no variable left out of it", async () => {
  // Windows gives a child PATH and a few other names even when they are left out, but not PATHEXT.
  const name = windows ? "PATHEXT" : "PATH";
  expect(process.env[name]).toBeString();
  const env = Object.fromEntries(Object.entries(base.env).filter(([key]) => key.toUpperCase() !== name));
  const end = await runBounded(bun(`console.log(process.env.GIVEN, process.env.${name} ?? "absent", require("node:path").basename(process.cwd()))`), { ...base, env: { ...env, GIVEN: "given" } });
  expect(new TextDecoder().decode(end.stdout).trim()).toBe(`given absent ${basename(DIR)}`);
});

test("a child that prints forever is stopped", async () => {
  const end = await runBounded(bun("for(;;) process.stdout.write('x'.repeat(65536))"), base);
  expect(end).toMatchObject({ failure: "output", code: null });
  expect(end.stdout.length).toBe(0);
});
test("exactly the limit passes and one byte more does not, on either stream", async () => {
  for (const stream of ["stdout", "stderr"]) {
    const print = (n: number) => runBounded(bun(`await Bun.write(Bun.${stream}, 'x'.repeat(${n}))`), { ...base, maxBytes: 1000 });
    expect(await print(1000)).toMatchObject({ code: 0, failure: null });
    expect(await print(1001)).toEqual({ ...EMPTY, failure: "output" });
  }
});
test("a command that does not exist, an empty one and a missing folder are failures to start", async () => {
  for (const [cmd, cwd] of [[["sandbox-no-such-program"], DIR], [[], DIR], [bun("0"), join(DIR, "absent")]] as const) expect(await runBounded(cmd, { ...base, cwd })).toEqual({ ...EMPTY, failure: "spawn" });
});

// The parent starts a grandchild, which writes down its process id once it runs. detached puts it in a group of its own on Linux.
const family = (file: string, detached: boolean, parentStays: boolean) => bun(`
  const child = Bun.spawn([process.execPath, "-e", ${JSON.stringify(`require("node:fs").writeFileSync(${JSON.stringify(file)}, String(process.pid)); setInterval(() => {}, 1000)`)}], { stdout: "inherit", stderr: "inherit", detached: ${detached} });
  ${parentStays ? "setInterval(() => {}, 1000)" : `while (!require("node:fs").existsSync(${JSON.stringify(file)})) await Bun.sleep(20); process.exit(0)`}`);

test.each([["of its own group", true], ["of the same group", false]])("a child that hangs is stopped with a grandchild %s", async (_name, detached) => {
  const file = join(DIR, `pid-${detached}`);
  const started = performance.now(); // Not the wall clock, which can be set back during the wait.
  const end = await runBounded(family(file, detached, true), { ...base, timeoutMs: 3000 });
  expect(end).toEqual({ ...EMPTY, failure: "timeout" });
  expect(performance.now() - started).toBeGreaterThan(2900);
  expect(existsSync(file)).toBe(true);
  const pid = Number(readFileSync(file, "utf8"));
  expect(pid).toBeGreaterThan(0);
  expect(await until(() => !alive(pid))).toBe(true);
}, 30_000);

test("a grandchild that keeps the output open counts as running, and the limit still ends the call", async () => {
  const file = join(DIR, "pid-orphan");
  // On Windows a child that is not detached ends with its parent.
  const end = await runBounded(family(file, windows, false), { ...base, timeoutMs: 3000 });
  expect(end).toEqual({ ...EMPTY, failure: "timeout" });
  const pid = Number(readFileSync(file, "utf8"));
  // Windows does not find it, because its parent is gone. On Linux the group still holds it.
  if (windows) process.kill(pid, "SIGKILL");
  expect(await until(() => !alive(pid))).toBe(true);
}, 30_000);

test("this process can end while a grandchild that nothing finds lives on", async () => {
  const file = join(DIR, "pid-late"), script = join(DIR, "caller.ts");
  writeFileSync(script, `
    import { runBounded } from ${JSON.stringify(join(import.meta.dir, "proc.ts"))};
    const end = await runBounded(${JSON.stringify(family(file, true, false))}, { cwd: ${JSON.stringify(DIR)}, env: process.env as any, timeoutMs: 2000, maxBytes: 1000 });
    console.log(end.failure);`);
  const caller = Bun.spawn([process.execPath, script], { cwd: DIR, env: base.env, stdout: "pipe", stderr: "ignore", timeout: 15_000 });
  const code = await caller.exited;
  process.kill(Number(readFileSync(file, "utf8")), "SIGKILL"); // Throws when it was not alive, and then this proved nothing.
  expect(code).toBe(0);
  expect((await new Response(caller.stdout).text()).trim()).toBe("timeout");
}, 30_000);
// The system can keep a killed process for a while, for example while it waits for a drive.
test("a child whose end nobody hears of does not hold the call", async () => {
  const real = Bun.spawn;
  const spy = spyOn(Bun, "spawn").mockImplementation(((cmd: string[], options: object) => {
    const child = real(cmd, options);
    return new Proxy(child, { get: (_, key) => { const value = key === "exited" ? new Promise(() => {}) : Reflect.get(child, key, child); return typeof value === "function" ? value.bind(child) : value; } });
  }) as never);
  // With nothing left to wait for, Bun would stand still here and not even end the test by its limit.
  const from = performance.now(), awake = setInterval(() => {}, 100);
  let end;
  try { end = await runBounded(bun("await Bun.sleep(30_000)"), { ...base, timeoutMs: 500 }); } finally { clearInterval(awake); spy.mockRestore(); }
  expect(end).toEqual({ ...EMPTY, failure: "timeout" }); expect(performance.now() - from).toBeLessThan(10_000);
}, 20_000);
