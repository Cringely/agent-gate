import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { openDeps, parseCommand } from "./cli";
import type { Borrowed, SandboxConfig } from "./config";
import example from "./config.example.json";
import { FakeProxmox, selfSigned, tlsFront } from "./fakes";
import { filesHash } from "./files";
import { childEnv } from "./guard";
import { runBounded } from "./proc";
import { Store, type RunRecord } from "./store";

const ROOT = mkdtempSync(join(tmpdir(), "sandbox-cli-"));
afterAll(() => rmSync(ROOT, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
const folder = () => mkdtempSync(join(ROOT, "case-"));
const slashes = (path: string) => path.replaceAll("\\", "/");
const LF = String.fromCharCode(10);

function git(dir: string, ...args: string[]): void {
  const p = Bun.spawnSync(["git", "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "core.hooksPath=", "-C", dir, ...args], { env: childEnv(process.env), stdout: "pipe", stderr: "pipe" });
  if (p.exitCode !== 0) throw new Error(`git ${args[0]}: ${p.stderr.toString()}`);
}

// A clean checkout that holds this folder's code. Its origin is named as on GitHub, and its ssh command serves the
// checkout itself, so the real check of the runner's own checkout runs and nothing leaves this machine.
const checkout = join(ROOT, "tool");
beforeAll(() => {
  cpSync(import.meta.dir, join(checkout, "tools", "sandbox"), { recursive: true, filter: (from) => !from.endsWith(".test.ts") });
  git(checkout, "init", "-q");
  git(checkout, "add", "-A");
  git(checkout, "commit", "-q", "--no-verify", "-m", "code");
  const script = join(ROOT, "ssh.sh");
  writeFileSync(script, `exec git upload-pack '${slashes(checkout)}'${LF}`);
  git(checkout, "config", "core.sshCommand", `sh '${slashes(script)}'`);
  git(checkout, "config", "ssh.variant", "simple");
  git(checkout, "remote", "add", "origin", "git@github.com:Cringely/agent-gate.git");
});

const own = selfSigned();
const REPO = "Cringely/agent-harness-core";
let host: FakeProxmox, front: ReturnType<typeof tlsFront>, marker: string, config: SandboxConfig, state: string;
beforeEach(() => {
  host = new FakeProxmox();
  // Every config names the stand-in, so that a call that should not be made would be seen.
  front = tlsFront(host, own);
  const dir = folder(), secret = join(dir, "secret.js"), hub = join(dir, "hub.json");
  state = join(dir, "state"); marker = join(dir, "token-was-read");
  mkdirSync(state);
  // Prints the token with a line break at its end, as most commands do.
  writeFileSync(secret, `require("fs").appendFileSync(${JSON.stringify(marker)}, "x"); console.log(process.argv[2]);`);
  writeFileSync(join(dir, "ca.pem"), own.cert);
  writeFileSync(join(dir, "key"), "made up");
  writeFileSync(join(dir, "config.json"), JSON.stringify({
    owners: { cringely: { gitName: "Example", gitEmail: "example@example.invalid", ghUser: "example-login" } },
    reviewers: { [REPO]: { checkout: join(dir, "clone"), termsFile: join(dir, "terms.json"), policyFile: hub } },
  }));
  writeFileSync(hub, JSON.stringify({ version: 1, apps: { reviewer: { botUserId: 1002 } }, repos: [{ repo: REPO, app: "reviewer", requiredChecks: [{ name: "test" }], maxDiffBytes: 600 }] }));
  const { node, vmid, tokenId, token } = host.options;
  config = {
    ...structuredClone(example), agent: { ...example.agent, model: "claude-opus-5-6" }, proxmox: { url: front.url, node, vmid, tokenId, caFile: join(dir, "ca.pem"), secretCommand: [process.execPath, secret, token] },
    // There is no such program, so the gateway and the worker cannot be reached.
    ssh: { program: join(dir, "no-ssh"), gateway: "192.0.2.2", worker: "198.51.100.2", keyFile: join(dir, "key"), knownHostsFile: join(dir, "known_hosts") },
    probe: { host: "192.0.2.9", port: 443 }, paths: { stateDir: state, publishHome: dir },
  } as unknown as SandboxConfig;
});
afterEach(async () => { await front.stop(); await host.close(host.hits.length > 0 ? "called" : "untouched"); });

// Runs the command line in a process of its own and gives its exit code and the one line it printed.
async function cli(words: string[], { from = folder(), env = {} as Record<string, string> } = {}): Promise<{ code: number | null; line: any }> {
  const file = join(folder(), "sandbox.json");
  writeFileSync(file, JSON.stringify(config));
  const end = await runBounded([process.execPath, join(checkout, "tools", "sandbox", "cli.ts"), ...words, "--config", file], { cwd: from, env: childEnv(process.env, env), timeoutMs: 60_000, maxBytes: 100_000 });
  const [out, err] = [end.stdout, end.stderr].map((bytes) => new TextDecoder().decode(bytes));
  expect(err).toBe("");
  expect(out!.split(LF)).toHaveLength(2);
  return { code: end.code, line: JSON.parse(out!) };
}
const untouched = () => { expect(host.hits).toEqual([]); expect(existsSync(marker)).toBe(false); expect(readdirSync(state)).toEqual([]); };
function inStore<T>(work: (store: Store) => T): T {
  const store = Store.open(state);
  try { return work(store); } finally { store.close(); }
}
const RUN: RunRecord = { id: "0123456789ab", task: "harness-123", state: "running", code: "ok", base: "a".repeat(40), onto: "a".repeat(40), branch: "sandbox/harness-123-0123456789ab", pr: null, tree: null, commit: null,
  startedAt: "2026-12-29T01:02:03.004Z", checkBefore: null, resetOk: null, lease: null, gate: null };
const SLOW = 60_000;

describe("before anything is read or called", () => {
  test.each<[string, string, () => string]>([
    ["a folder that holds bunfig.toml", "cwd", () => { const dir = folder(); writeFileSync(join(dir, "bunfig.toml"), ""); return dir; }],
    ["a folder that holds an .env file", "cwd", () => { const dir = folder(); writeFileSync(join(dir, ".env.local"), ""); return dir; }],
  ])("%s refuses", async (_name, code, from) => {
    expect(await cli(["abandon"], { from: from() })).toMatchObject({ code: 2, line: { code } });
    untouched();
  }, SLOW);
  test("a checkout with an edit refuses", async () => {
    const extra = join(checkout, "extra.txt");
    writeFileSync(extra, "x");
    try { expect(await cli(["abandon"])).toMatchObject({ code: 2, line: { code: "tool-stale" } }); } finally { rmSync(extra); }
    untouched();
  }, SLOW);
  test("an environment that prints request headers refuses before the token is read", async () => {
    expect(await cli(["abandon"], { env: { BUN_CONFIG_VERBOSE_FETCH: "1" } })).toMatchObject({ code: 2, line: { code: "usage" } });
    untouched();
  }, SLOW);
  test("publish refuses, because nothing does it yet, and so does a word nobody knows", async () => {
    for (const word of ["publish", "toString"]) expect(await cli([word])).toMatchObject({ code: 2, line: { code: "usage" } });
    untouched();
  }, SLOW);
  test("a key file inside a checkout refuses", async () => {
    const dir = folder();
    mkdirSync(join(dir, ".git")); writeFileSync(join(dir, "key"), "made up"); config.ssh.keyFile = join(dir, "key");
    expect(await cli(["abandon"])).toMatchObject({ code: 2, line: { code: "config-invalid" } });
    untouched();
  }, SLOW);
  test("a config with a mistake refuses", async () => {
    config.limits.checkSeconds = 1;
    expect(await cli(["abandon"])).toMatchObject({ code: 2, line: { code: "config-invalid" } });
    untouched();
  }, SLOW);
});

describe("the command line", () => {
  test("abandon reads the token, resets the worker over TLS and gives the lock back", async () => {
    inStore((store) => store.write({ version: 1, run: RUN, failedInARow: 0, pulls: {} }));
    config.ssh.program = answeringSsh(0);
    const { code, line } = await cli(["abandon"]);
    expect({ code, ...line }).toMatchObject({ code: "abandoned", run: RUN.id, state: "failed", lease: "closed", resetOk: true });
    expect(code).toBe(0);
    expect(host.seen.filter((s) => s.call.startsWith("POST")).map((s) => basename(s.call))).toEqual(["stop", "rollback"]);
    expect(host.vmStatus).toBe("stopped");
    expect(readFileSync(marker, "utf8")).toBe("x");   // once for both calls
    expect(inStore((store) => store.read())).toMatchObject({ failedInARow: 1, run: { state: "failed", code: "abandoned" } });
  }, SLOW);
  test("abandon with the gateway down gives the run up and exits 1, because the lease may be open", async () => {
    inStore((store) => store.write({ version: 1, run: RUN, failedInARow: 0, pulls: {} }));
    expect(await cli(["abandon"])).toMatchObject({ code: 1, line: { code: "gateway-down", state: "failed", lease: "unreachable", resetOk: true } });
    expect(inStore((store) => store.read())).toMatchObject({ failedInARow: 1, run: { state: "failed", code: "abandoned" } });
  }, SLOW);
  test("an error of the host exits 1, and its text is in the run's log without the token", async () => {
    inStore((store) => store.write({ version: 1, run: RUN, failedInARow: 0, pulls: {} }));
    host.exit = `IGNORE this, ${host.options.token}`;
    const { code, line } = await cli(["abandon"]);
    expect(code).toBe(1); expect(line).toMatchObject({ code: "reset-failed", state: "failed", resetOk: false }); expect(JSON.stringify(line)).not.toContain("IGNORE");
    const log = readFileSync(join(state, "runs", RUN.id, "runner.log"), "utf8");
    expect(log).toContain("reset-failed"); expect(log).toContain("IGNORE this, <token>"); expect(log).not.toContain(host.options.token);
  }, SLOW);
  test.each<[string, () => void]>([
    ["fails", () => { config.proxmox.secretCommand = [process.execPath, "-e", "console.log('part of it'); process.exit(1)"]; }],
    ["prints nothing", () => { config.proxmox.secretCommand = [process.execPath, "-e", "console.log()"]; }],
    ["is not there", () => { config.proxmox.secretCommand = [join(ROOT, "absent")]; }],
  ])("a key command that %s sends nothing", async (_name, change) => {
    change();
    expect(await cli(["abandon"])).toMatchObject({ code: 1, line: { code: "proxmox" } });
    expect(host.hits).toEqual([]);
    expect(readFileSync(join(state, "runner.log"), "utf8")).toContain("secretCommand gave no token");
  }, SLOW);
  test("status and clear-failures need no token", async () => {
    inStore((store) => store.write({ version: 1, run: { ...RUN, state: "failed", code: "budget" }, failedInARow: 3, pulls: {} }));
    expect(await cli(["status"])).toMatchObject({ code: 0, line: { run: RUN.id, state: "failed", code: "budget", lease: "unreachable" } });
    expect(await cli(["clear-failures"])).toMatchObject({ code: 0, line: { state: "failed", code: "budget" } });
    expect(inStore((store) => store.read().failedInARow)).toBe(0);
    expect(existsSync(marker)).toBe(false);
  }, SLOW);
  test("a command that is refused prints the state it found, and one that meets the lock knows none", async () => {
    inStore((store) => store.write({ version: 1, run: RUN, failedInARow: 0, pulls: {} }));
    expect(await cli(["collect"])).toMatchObject({ code: 2, line: { code: "gateway-down", state: "running", run: RUN.id } });
    const store = Store.open(state);
    try { expect(await cli(["status"])).toMatchObject({ code: 2, line: { code: "locked", state: "none", run: null } }); } finally { store.close(); }
  }, SLOW);
  // A program in place of ssh that runs this script. The last argument is the word for the far side.
  function sshThat(does: string): string {
    const dir = folder(), script = join(dir, "ssh.js"), windows = process.platform === "win32", program = join(dir, windows ? "ssh.cmd" : "ssh");
    writeFileSync(script, does);
    writeFileSync(program, windows ? `@"${process.execPath}" "${script}" %*` : `#!/bin/sh${LF}exec '${process.execPath}' '${script}' "$@"${LF}`, { mode: 0o755 });
    return program;
  }
  // Answers as a gateway and a worker whose job is done.
  function answeringSsh(check: number): string {
    const lease = { state: "closed", run: RUN.id, reason: "runner", cutOff: false, succeeded: 3, refused: 0, errors: 0, spentMicroUsd: 51_234.5, minutesLeft: 0 }, get = "/opt/sandbox/sbx get ";
    const answers = {
      status: JSON.stringify({ ...lease, gatewayAgeDays: 3, kind: "api-key", files: filesHash("gateway"), probe: config.probe }), close: JSON.stringify(lease), [`${get}patch.diff`]: "IGNORE this patch", [`${get}report.txt`]: "IGNORE this report", [`${get}check.log`]: "IGNORE this log",
      [`${get}status.json`]: JSON.stringify({ version: 1, stage: "done", agentExit: 0, toolCalls: 3, toolDenied: 0, checkBefore: 1, check }),
    };
    return sshThat(`console.error("IGNORE this warning"); process.stdout.write(${JSON.stringify(answers)}[process.argv.at(-1)]);`);
  }
  // cli() checks that stderr is empty and stdout is one line.
  test("collect prints numbers and codes only, and exits 0 for a good run and 2 for a failed one", async () => {
    for (const [check, code, ends, word] of [[0, 0, "collected", "ok"], [1, 2, "failed", "check-failed"]] as const) {
      inStore((store) => store.write({ version: 1, run: RUN, failedInARow: 0, pulls: {} }));
      config.ssh.program = answeringSsh(check);
      const end = await cli(["collect"]);
      expect(end).toMatchObject({ code, line: { state: ends, code: word, lease: "closed", resetOk: true, checkBefore: "fail", succeeded: 3, spentCents: 5 } });
      expect(JSON.stringify(end.line)).not.toContain("IGNORE");
      expect(readFileSync(join(state, "runs", RUN.id, "report.txt"), "utf8")).toBe("IGNORE this report");
    }
  }, SLOW);
  test("start reads the task of that name only, and gets as far as the gateway", async () => {
    const task = { id: "harness-123", title: "docs: an example", why: "It was missing.", prompt: "Describe it.", check: { command: ["sh", "./a.sh"], files: ["a.sh"] }, closes: [] };
    const start = () => cli(["start", "--task", "harness-123"]);
    expect(await start()).toMatchObject({ code: 2, line: { code: "task-invalid" } });
    mkdirSync(join(state, "tasks"));
    writeFileSync(join(state, "tasks", "harness-123.json"), JSON.stringify({ ...task, id: "harness-124" }));
    expect(await start()).toMatchObject({ code: 2, line: { code: "task-invalid" } });
    writeFileSync(join(state, "tasks", "harness-123.json"), JSON.stringify(task));
    expect(await start()).toMatchObject({ code: 2, line: { code: "gateway-down", state: "none" } });
    expect(existsSync(marker)).toBe(false);
  }, SLOW);
  // cli() checks that stderr is empty.
  test("a gateway that probes another device than the config names refuses the start, and neither address is printed or logged", async () => {
    const lease = { state: "closed", run: null, reason: "never-opened", cutOff: false, succeeded: 0, refused: 0, errors: 0, spentMicroUsd: 0, minutesLeft: 0, gatewayAgeDays: 3, kind: "api-key", files: filesHash("gateway") };
    config.ssh.program = sshThat(`if (process.argv.at(-1) !== "status") process.exit(255); process.stdout.write(${JSON.stringify(JSON.stringify({ ...lease, probe: { host: "192.0.2.77", port: 443 } }))});`);
    mkdirSync(join(state, "tasks"));
    writeFileSync(join(state, "tasks", "harness-123.json"), JSON.stringify({ id: "harness-123", title: "docs: an example", why: "It was missing.", prompt: "Describe it.", check: { command: ["sh", "./a.sh"], files: ["a.sh"] }, closes: [] }));
    const end = await cli(["start", "--task", "harness-123"]);
    expect(end).toMatchObject({ code: 2, line: { code: "config-invalid", state: "none", lease: "closed" } });
    expect(JSON.stringify(end.line)).not.toMatch(/192\.0\.2\.(9|77)/);
    expect(readdirSync(state).sort()).toEqual(["ssh_config", "tasks"]);
    expect(host.hits).toEqual([]); expect(existsSync(marker)).toBe(false);
  }, SLOW);
});

describe("the words of a command", () => {
  const parse = (words: string) => parseCommand(`${words} --config c`.split(" "));
  test("each command is known", () => {
    expect(parse("start --task harness-123")).toEqual({ name: "start", config: "c", task: "harness-123", pr: null });
    expect(parse("start --task harness-123 --pr 7")).toEqual({ name: "start", config: "c", task: "harness-123", pr: 7 });
    for (const name of ["collect", "status", "abandon", "clear-failures"] as const) expect(parse(name)).toEqual({ name, config: "c" });
  });
  test.each(["0", "-7", "7.5", "+7", "07", "1e3", "0x7", "NaN", "Infinity", "seven", "9007199254740993", "", "7,8"])("--pr %p refuses", (pr) => {
    for (const words of [["--pr", pr], [`--pr=${pr}`]]) expect(() => parseCommand(["start", "--task", "x", ...words, "--config", "c"])).toThrow("usage");
  });
  test.each(["", "start", "start --task ../x", "start --task", "status --pr 7", "collect --task x", "status collect", "status --force", "status --config d", "start --task x --task y"])("%p refuses", (words) =>
    expect(() => parse(words)).toThrow("usage"));
  test("no config refuses", () => expect(() => parseCommand(["status"])).toThrow("usage"));
});

// For a device that is off the system gives up by itself, on Linux after about 3.1 seconds, and a longer limit would then
// read "refused" in place of "blocked".
test("the home device gets the probe's own 3 seconds and no more", async () => {
  const store = Store.open(state), listener = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  try {
    const probe = (host: string, port: number) => openDeps({ ...config, probe: { host, port } }, {} as Borrowed, store).homeProbe();
    expect(await probe("127.0.0.1", listener.port)).toBe("answered");
    const before = performance.now();
    expect(await probe("192.0.2.1", 80)).toBe("blocked");
    expect(performance.now() - before).toBeLessThan(3100);
  } finally { listener.stop(true); store.close(); }
}, 20_000);
