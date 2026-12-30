import { expect, test } from "bun:test";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseGatectl, probeTarget } from "./gatectl";

test.each(["open", "close", "status", "probe"] as const)("%s is a command", (word) => expect(parseGatectl(word)).toBe(word));
test.each([
  ["a second command", "status; id"], ["a space after it", "status "], ["a space before it", " status"], ["capitals", "Status"],
  ["a line break after it", `status${String.fromCharCode(10)}`], ["two words", "open close"], ["an inherited name", "constructor"], ["nothing", ""], ["no command at all", undefined],
])("%s is refused", (_n, command) => expect(parseGatectl(command)).toBeNull());

const run = (command: string | undefined, stdin = "") => {
  const { SSH_ORIGINAL_COMMAND: _, ...env } = process.env;
  const end = Bun.spawnSync([process.execPath, `${import.meta.dir}/gatectl.ts`], { env: command === undefined ? env : { ...env, SSH_ORIGINAL_COMMAND: command }, stdin: Buffer.from(stdin) });
  return { exit: end.exitCode, out: end.stdout.toString() };
};
const line = (answer: object) => `${JSON.stringify(answer)}${String.fromCharCode(10)}`;
test.each([["no command", undefined], ["a second command", "status; id"]])("%s ends with exit 2", (_n, command) =>
  expect(run(command)).toEqual({ exit: 2, out: line({ error: "unknown" }) }));
test("more than 1024 bytes are refused, not cut short", () =>
  expect(run("open", "x".repeat(1025))).toEqual({ exit: 2, out: line({ error: "bad-request" }) }));
// There is no broker on the machine that runs the tests.
test.each(["open", "close", "status"])("%s without a broker says so and ends with exit 1", (command) =>
  expect(run(command, "{}")).toEqual({ exit: 1, out: line({ error: "broker" }) }));
test("the pair to probe is read anew each time, so that the status names the one a probe would call now", () => {
  const dir = mkdtempSync(join(tmpdir(), "probe-")), file = join(dir, "probe.json");
  try {
    for (const pair of [{ host: "192.0.2.9", port: 443 }, { host: "192.0.2.10", port: 80 }]) {
      writeFileSync(file, JSON.stringify(pair));
      expect(probeTarget(file)).toEqual(pair);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
test.each(["router.example", "0.0.0.0", "127.0.0.1", "239.1.2.3", "255.255.255.255", "2001:db8::9", "", null, 1])("the gateway does not take %p for the device to probe", (host) => {
  const dir = mkdtempSync(join(tmpdir(), "probe-")), file = join(dir, "probe.json");
  try {
    writeFileSync(file, JSON.stringify({ host, port: 443 }));
    expect(() => probeTarget(file)).toThrow("not the address of one device");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
// The broker itself, with its two folders moved into the test's own. Only its socket is asked, so nothing leaves the machine.
test("the running broker reads the pair anew for each status", async () => {
  const dir = mkdtempSync(join(tmpdir(), "broker-")).replaceAll("\\", "/"), socket = `${dir}/control.sock`, free = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } }), port = free.port;
  free.stop(true);
  cpSync(join(import.meta.dir, ".."), join(dir, "code"), { recursive: true, filter: (from) => !/[\\/](capture|gate|host|image)$|\.test\.ts$/.test(from) });
  for (const file of ["main.ts", "gatectl.ts"]) {
    const path = join(dir, "code", "broker", file);
    writeFileSync(path, readFileSync(path, "utf8").replaceAll("/etc/sandbox-broker", dir).replaceAll("/run/sandbox-broker", dir));
  }
  const pair = (value: object) => writeFileSync(join(dir, "probe.json"), JSON.stringify(value));
  writeFileSync(join(dir, "config.json"), JSON.stringify({ listen: "127.0.0.1", port, kind: "api-key", builtAt: "2026-12-29T00:00:00Z", files: "0".repeat(64) }));
  writeFileSync(join(dir, "credential"), "made-up");
  pair({ host: "192.0.2.9", port: 443 });
  const broker = Bun.spawn([process.execPath, join(dir, "code", "broker", "main.ts")], { cwd: dir, stdout: "ignore", stderr: "pipe" });
  try {
    const ask = async (): Promise<unknown> => (await (await fetch("http://x/status", { unix: socket })).json() as { probe: unknown }).probe;
    let first: unknown;
    for (let i = 0; first === undefined && i < 100; i++) first = await ask().catch(() => Bun.sleep(100));
    if (first === undefined) { broker.kill(); throw new Error(`no answer: ${await new Response(broker.stderr).text()}`); }
    expect(first).toEqual({ host: "192.0.2.9", port: 443 });
    pair({ host: "192.0.2.10", port: 80 });
    expect(await ask()).toEqual({ host: "192.0.2.10", port: 80 });
  } finally {
    broker.kill();
    await broker.exited;
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}, 30_000);
test("a probe without its config is an error, never blocked", () =>
  expect(run("probe")).toEqual({ exit: 1, out: line({ error: "probe" }) }));
