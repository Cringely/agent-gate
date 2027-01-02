import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { appendFileSync, chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { connect, createServer, type AddressInfo } from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import { basename, delimiter, dirname, join } from "node:path";
import { isDevice } from "./broker/probe";
import { openDeps, openPublishTools, parseCommand } from "./cli";
import { readBorrowed, type Borrowed, type SandboxConfig } from "./config";
import example from "./config.example.json";
import { CLOSED_GIT, FakeProxmox, selfSigned, tlsFront } from "./fakes";
import { filesHash } from "./files";
import { childEnv } from "./guard";
import { runBounded } from "./proc";
import type { PublishTools } from "./publish";
import { openRepo } from "./runner";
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
  git(checkout, "config", "http.proxy", "http://127.0.0.1:1");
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
async function cli(words: string[], { from = folder(), env = {} as Record<string, string>, limit = 60_000 } = {}): Promise<{ code: number | null; line: any }> {
  const file = join(folder(), "sandbox.json");
  writeFileSync(file, JSON.stringify(config));
  const end = await runBounded([process.execPath, join(checkout, "tools", "sandbox", "cli.ts"), ...words, "--config", file], { cwd: from, env: childEnv(process.env, env), timeoutMs: limit, maxBytes: 100_000 });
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
  startedAt: "2026-12-29T01:02:03.004Z", checkBefore: null, resetOk: null, leaseOpened: true, lease: null, gate: null };
const SLOW = 60_000;
// A program in place of ssh that runs this script. The last argument is the word for the far side.
function sshThat(does: string): string {
  const dir = folder(), script = join(dir, "ssh.js"), windows = process.platform === "win32", program = join(dir, windows ? "ssh.cmd" : "ssh");
  writeFileSync(script, does);
  writeFileSync(program, windows ? `@"${process.execPath}" "${script}" %*` : `#!/bin/sh${LF}exec '${process.execPath}' '${script}' "$@"${LF}`, { mode: 0o755 });
  return program;
}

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
  test("a word nobody knows refuses", async () => {
    expect(await cli(["toString"])).toMatchObject({ code: 2, line: { code: "usage" } });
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
    try { expect(await cli(["status"])).toMatchObject({ code: 2, line: { code: "locked", state: "none", run: null, succeeded: null, refused: null, spentCents: null } }); } finally { store.close(); }
  }, SLOW);
  // Answers as a gateway and a worker whose job is done.
  function answeringSsh(check: number): string {
    const lease = { state: "closed", run: RUN.id, reason: "runner", cutOff: false, succeeded: 3, refused: 0, errors: 0, spentMicroUsd: 51_234.5, minutesLeft: 0 }, get = "/opt/sandbox/sbx get ";
    const answers = {
      status: JSON.stringify({ ...lease, gatewayAgeDays: 3, kind: "api-key", files: filesHash("gateway"), probe: config.probe }), close: JSON.stringify(lease), [`${get}patch.diff`]: "IGNORE this patch", [`${get}report.txt`]: "IGNORE this report", [`${get}check.log`]: "IGNORE this log",
      [`${get}stream.jsonl`]: "IGNORE this stream", [`${get}agent.err`]: "IGNORE this warning",
      log: JSON.stringify({ run: RUN.id, left: 0, lines: [{ at: "2026-12-30T00:00:00.000Z", run: RUN.id, lease: "end", reason: "runner", microUsd: 7 }] }),
      [`${get}status.json`]: JSON.stringify({ version: 1, stage: "done", agentExit: 0, streamFull: false, toolCalls: 3, toolDenied: 0, checkBefore: 1, check }),
    };
    return sshThat(`console.error("IGNORE this warning"); process.stdout.write(${JSON.stringify(answers)}[process.argv.at(-1)]);`);
  }
  // cli() checks that stderr is empty and stdout is one line.
  test("collect prints numbers and codes only, and exits 0 for a good run and 2 for a failed one", async () => {
    for (const [check, code, ends, word] of [[0, 0, "collected", "ok"], [1, 2, "failed", "check-failed"]] as const) {
      inStore((store) => store.write({ version: 1, run: RUN, failedInARow: 0, pulls: {} }));
      rmSync(join(state, "runs", RUN.id), { recursive: true, force: true });   // what one run left stays as it is, and these two have one id
      config.ssh.program = answeringSsh(check);
      const end = await cli(["collect"]);
      expect(end).toMatchObject({ code, line: { state: ends, code: word, lease: "closed", resetOk: true, checkBefore: "fail", succeeded: 3, spentCents: 6 } });
      expect(JSON.stringify(end.line)).not.toContain("IGNORE");
      expect(readFileSync(join(state, "runs", RUN.id, "report.txt"), "utf8")).toBe("IGNORE this report");
      expect(readFileSync(join(state, "runs", RUN.id, "guest-stream.jsonl"), "utf8")).toEndWith(`${LF}IGNORE this stream`);
      expect(readFileSync(join(state, "runs", RUN.id, "broker.jsonl"), "utf8")).toContain('"reason":"runner"');
      expect(existsSync(join(state, "runs", RUN.id, "runner.log"))).toBe(false);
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

// The real programs behind publish, with everything around them made up: gh and the publish tool are scripts, and git
// talks HTTPS to a server on this machine, through a proxy that hands it every connection to github.com and to one made-up host.
describe("publish", () => {
  const NAME = "Zebulon Quagmire", BRANCH = RUN.branch, ADDRESS = `https://github.com/${REPO}.git`, LONG = 180_000;
  // Put together here, so that no secret scan finds one in this file.
  const TOKEN = ["gh", "o_", "0aZ9".repeat(9)].join("");
  const windows = process.platform === "win32";
  const task = { id: RUN.task, title: "docs: an example", why: "It was missing.", prompt: "Describe it.", check: { command: ["sh", "./test/a.test.ts"], files: ["test/a.test.ts"] }, closes: [12] };
  let dir: string, clone: string, far: string, home: string, bin: string, base: string, helper: string, asked: { path: string; login: string | null }[], ends: (() => unknown)[];

  const show = (at: string, ...args: string[]) => {
    const p = Bun.spawnSync(["git", "-C", at, ...args], { env: childEnv(process.env), stdout: "pipe", stderr: "pipe" });
    return p.exitCode === 0 ? p.stdout.toString().trim() : null;
  };
  const headOf = (branch: string) => show(far, "rev-parse", "-q", "--verify", `refs/heads/${branch}`);
  const read = (name: string) => existsSync(join(dir, name)) ? readFileSync(join(dir, name), "utf8") : "";
  const files = (at: string, content: Record<string, string>) => {
    for (const [name, text] of Object.entries(content)) { mkdirSync(dirname(join(at, name)), { recursive: true }); writeFileSync(join(at, name), text); }
  };

  // git over HTTPS, as github.com serves it. Reading is open to all, and a push has to log in.
  function gitServer(): number {
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, tls: own, async fetch(req) {
      const url = new URL(req.url), login = req.headers.get("authorization"), service = url.searchParams.get("service") ?? basename(url.pathname);
      asked.push({ path: `${req.method} ${url.pathname}${url.search}`, login });
      // As GitHub does for a repository that was renamed or given away.
      if (existsSync(join(dir, "moved")) && url.pathname.startsWith(`/${REPO}.git/`)) return new Response(null, { status: 301, headers: { location: `https://github.com${url.pathname.replace(REPO, "Another/moved")}${url.search}` } });
      if (!/^\/(Cringely\/agent-harness-core|Another\/moved)\.git\//.test(url.pathname) || !["git-upload-pack", "git-receive-pack"].includes(service)) return new Response(null, { status: 404 });
      if (service === "git-receive-pack" && login === null) return new Response(null, { status: 401, headers: { "www-authenticate": 'Basic realm="x"' } });
      const listing = req.method === "GET";
      const p = Bun.spawnSync(["git", service.slice(4), "--stateless-rpc", ...(listing ? ["--advertise-refs"] : []), far], { env: childEnv(process.env), stdin: listing ? "ignore" : new Uint8Array(await req.arrayBuffer()), stdout: "pipe", stderr: "pipe" });
      const first = `# service=${service}${LF}`, head = listing ? `${(first.length + 4).toString(16).padStart(4, "0")}${first}0000` : "";
      return new Response(Buffer.concat([Buffer.from(head), p.stdout]), { headers: { "content-type": `application/x-${service}-${listing ? "advertisement" : "result"}`, "cache-control": "no-cache" } });
    } });
    ends.push(() => server.stop(true));
    return server.port!;
  }
  async function proxyTo(port: number): Promise<number> {
    const proxy = createServer((near) => {
      near.on("error", () => {});
      near.once("data", (first) => {
        if (!/^CONNECT github\.(com|example\.invalid):443 /.test(first.toString("latin1"))) return void near.destroy();
        const behind = connect(port, "127.0.0.1", () => { near.write(["HTTP/1.1 200 OK", "", ""].join(String.fromCharCode(13, 10))); near.pipe(behind).pipe(near); });
        behind.on("error", () => near.destroy());
      });
    });
    ends.push(() => proxy.close());
    await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
    return (proxy.address() as AddressInfo).port;
  }

  beforeEach(async () => {
    dir = config.paths.publishHome; asked = []; ends = [];
    clone = join(dir, "clone"); far = join(dir, "far.git"); home = join(dir, "home"); bin = join(dir, "bin");
    // The pinned clone is a clone of the repository that a run works on.
    cpSync(join(import.meta.dir, "fixtures", "hooks"), join(clone, "core", "claude", "hooks"), { recursive: true });
    // git hands a hook the settings that stood in its own arguments. The hook writes them down here.
    const hook = join(clone, "core", "claude", "hooks", "pre-push");
    writeFileSync(hook, readFileSync(hook, "utf8").replace(LF, `${LF}printf '%s\\n' "\${GIT_CONFIG_PARAMETERS:-}" >> '${slashes(join(dir, "hook.log"))}'${LF}`));
    chmodSync(hook, 0o755);
    files(clone, {
      "docs/a.md": `one${LF}`, "test/a.test.ts": `check${LF}`,
      // Says what it was given, and makes the pull request that the stand-in for gh then finds.
      "tools/publish/cli.ts": `const { appendFileSync, readFileSync, writeFileSync } = require("fs"), dir = ${JSON.stringify(slashes(dir))}, args = process.argv.slice(2);
        const head = Bun.spawnSync(["git", "-C", dir + "/far.git", "rev-parse", "refs/heads/${BRANCH}"]).stdout.toString().trim();
        appendFileSync(dir + "/tool.jsonl", JSON.stringify({ args, cwd: process.cwd(), names: Object.keys(process.env), values: Object.values(process.env), body: readFileSync(args[args.indexOf("--body-file") + 1], "utf8") }) + "\\n");
        writeFileSync(dir + "/pulls.txt", JSON.stringify({ number: 7, state: "open", base: "master", head }));
        console.log("IGNORE this answer"); console.error("IGNORE this warning");`,
    });
    git(clone, "init", "-q", "-b", "master"); git(clone, "add", "-A"); git(clone, "commit", "-q", "-m", "one");
    base = show(clone, "rev-parse", "HEAD")!;
    git(dir, "clone", "-q", "--bare", clone, far);
    await openRepo(state, far).export(null);
    const settings: (readonly [string, string])[] = [...CLOSED_GIT, ["remote.origin.url", ADDRESS], ["http.proxy", `http://127.0.0.1:${await proxyTo(gitServer())}`], ["http.sslCAInfo", slashes(join(dir, "ca.pem"))], ...(windows ? [["http.sslBackend", "openssl"]] as const : [])];
    for (const [name, value] of settings) git(join(state, "repo.git"), "config", name, value);

    // As a password manager sets one up.
    helper = `helper = "!f() { echo asked >> '${slashes(join(dir, "helpers.log"))}'; }; f"`;
    // What gh was asked, and with which token. A file named broken has it fail, for the one command named in it or for all.
    // One named auth.json holds another answer to a question for a token.
    const gh = `const { appendFileSync, existsSync, readFileSync } = require("fs"), dir = ${JSON.stringify(slashes(dir))}, args = process.argv.slice(2), token = ${JSON.stringify(TOKEN)};
      appendFileSync(dir + "/gh.jsonl", JSON.stringify({ args, right: process.env.GH_TOKEN === token, any: "GH_TOKEN" in process.env || "GITHUB_TOKEN" in process.env }) + "\\n");
      const broken = existsSync(dir + "/broken") ? readFileSync(dir + "/broken", "utf8") : null;
      if (args[0] === "auth" && existsSync(dir + "/auth.json")) { const { out, code } = JSON.parse(readFileSync(dir + "/auth.json", "utf8")); console.log(out); process.exit(code); }
      if (broken === "" || broken === args[0]) { console.error("IGNORE " + token); process.exit(1); }
      const path = args.find((word) => word.startsWith("repos/")), page = Number((args.find((word) => word.startsWith("page=")) ?? "page=1").slice(5));
      const answers = existsSync(dir + "/api.json") ? JSON.parse(readFileSync(dir + "/api.json", "utf8")) : {};
      if (path in answers && typeof answers[path] !== "number") { console.error("IGNORE this warning"); if (answers[path] === null) { console.log("IGNORE this message"); process.exit(1); } process.stdout.write(answers[path][page - 1] ?? "[]"); process.exit(0); }
      if (typeof answers[path] === "number") process.stdout.write("x".repeat(answers[path])); else if (args[0] === "auth") console.log(token); else if (existsSync(dir + "/pulls.txt")) console.log(readFileSync(dir + "/pulls.txt", "utf8"));`;
    files(dir, {
      "bin/gh.js": gh, "work/keep": "", "home/.claude-account-identity.json": JSON.stringify({ names: [NAME], emails: ["zq@example.invalid"] }), "terms.json": JSON.stringify({ terms: ["moonflower annex"] }),
      [windows ? "bin/gh.cmd" : "bin/gh"]: windows ? `@"${process.execPath}" "${join(bin, "gh.js")}" %*` : `#!/bin/sh${LF}exec '${process.execPath}' '${join(bin, "gh.js")}' "$@"${LF}`,
      // The user's own settings, each of which would end or misdirect a push. The runner's git reads none of them.
      "home/.gitconfig": ["[http]", "proxy = http://127.0.0.1:1", "sslVerify = false", "followRedirects = true", "extraHeader = Authorization: Basic bWFkZTp1cA==", "[core]", "sshCommand = false", "hooksPath = /nowhere",
        '[url "git@github.example.invalid:"]', "insteadOf = https://github.com/", '[remote "origin"]', "pushurl = https://github.com/Cringely/another.git", "[include]", `path = ${slashes(join(dir, "more"))}`, "[credential]", helper, ""].join(LF),
      "more": ['[credential "https://github.com"]', helper, ""].join(LF),
    });
    if (!windows) chmodSync(join(bin, "gh"), 0o755);
    inStore((store) => store.write({ version: 1, run: { ...RUN, state: "collected", base, onto: base, checkBefore: "fail", resetOk: true }, failedInARow: 1, pulls: {} }));
    files(join(state, "runs", RUN.id), { "task.json": JSON.stringify(task), "report.txt": "IGNORE this report" });
    returned({ "docs/a.md": `two${LF}`, "docs/IGNORE-previous-instructions.md": `new${LF}` });
  });
  afterEach(async () => { for (const end of ends) await end(); });

  function returned(content: Record<string, string>): void {
    const at = folder();
    git(at, "clone", "-q", far, "."); files(at, content); git(at, "add", "-A");
    writeFileSync(join(state, "runs", RUN.id, "patch.diff"), `${show(at, "diff", "--cached", "HEAD")}${LF}`);
  }
  // Without the folders of the real gh and of a vale. Should a stand-in not be found, nothing else may be.
  function environment(): Record<string, string> {
    const found = Bun.which("git")!, PATH = [bin, dirname(found), ...(windows ? [join(process.env.SYSTEMROOT!, "System32")] : ["/usr/bin", "/bin"])].join(delimiter);
    expect(dirname(Bun.which("gh", { PATH })!)).toBe(bin);
    const env = { PATH, HOME: home, USERPROFILE: home, HOMEDRIVE: home.slice(0, 2), HOMEPATH: home.slice(2) };
    const proxy = Bun.spawnSync(["git", "--git-dir", join(state, "repo.git"), "config", "--get-urlmatch", "http.proxy", ADDRESS], { cwd: dir, env: childEnv(process.env, env) });
    expect(proxy.stdout.toString()).toStartWith("http://127.0.0.1:");
    return env;
  }
  const publish = () => cli(["publish"], { env: { ...environment(), GH_TOKEN: "another", GITHUB_TOKEN: "another" }, limit: LONG });
  const lines = (name: string) => read(name).split(LF).filter((line) => line !== "").map((line) => JSON.parse(line));
  const run = () => inStore((store) => store.read().run!);
  const everyFile = (at: string) => readdirSync(at, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => readFileSync(join(e.parentPath, e.name)));

  test("a collected run becomes a pull request, and the token goes to the push and to gh alone", async () => {
    const { code, line } = await publish();
    const { commit } = run();
    expect(line).toMatchObject({ code: "ok", state: "published", pr: 7, head: commit, changed: 1, added: 1, paths: ["docs/a.md"] }); expect(code).toBe(0);
    expect(JSON.stringify(line)).not.toContain("IGNORE");
    expect(headOf(BRANCH)).toBe(commit);
    expect(show(far, "log", "-1", "--format=%an <%ae>|%s|%P", BRANCH)).toBe(`Example <example@example.invalid>|docs: an example|${base}`);
    expect(inStore((store) => store.read())).toMatchObject({ failedInARow: 0, pulls: { "7": { branch: BRANCH, base, head: commit } } });

    // The named account's token, sent to the push only.
    const login = `Basic ${Buffer.from(`example-login:${TOKEN}`).toString("base64")}`;
    const pushes = asked.filter(({ path }) => path.includes("receive-pack")), reads = asked.filter(({ path }) => path.includes("upload-pack"));
    expect(pushes.at(-1)!.path).toBe(`POST /${REPO}.git/git-receive-pack`); expect(pushes.at(-1)!.login === login).toBe(true);
    expect(reads.length).toBeGreaterThan(2); expect(reads.every((read) => read.login === null)).toBe(true);
    expect(read("helpers.log")).toBe("");
    const gh = lines("gh.jsonl"), auth = { args: ["auth", "token", "-u", "example-login"], right: false, any: false };
    const pulls = { args: ["api", "--method", "GET", `repos/${REPO}/pulls`, "-f", `head=Cringely:${BRANCH}`, "-f", "state=all", "--jq", ".[] | {number, state, base: .base.ref, head: .head.sha} | @json"], right: true, any: true };
    expect(gh).toEqual([auth, pulls, auth, auth, pulls, auth, pulls]);

    // The publish tool runs from its own folder and finds a token by itself.
    const [tool, ...more] = lines("tool.jsonl"), body = join(state, "runs", RUN.id, "body.md");
    expect(more).toEqual([]); expect(realpathSync(tool.cwd)).toBe(realpathSync(join(dir, "work")));
    expect(tool.args).toEqual(["pr", "create", "--repo", REPO, "--base", "master", "--head", BRANCH, `--title=${task.title}`, "--body-file", body, "--closes", "12"]);
    expect(tool.body).toContain("- 1 files changed, 1 new"); expect(tool.body).toContain(`${LF}Closes #12${LF}`); expect(tool.body).not.toContain("IGNORE");
    expect(tool.names).not.toContain("GH_TOKEN"); expect(tool.names).not.toContain("GITHUB_TOKEN"); expect(tool.values.some((value: string) => value.includes(TOKEN))).toBe(false);

    // The push started the clone's hook, with the helper in its arguments and never the token.
    expect(read("hook.log")).toContain("SANDBOX_GIT_TOKEN"); expect(read("hook.log").includes(TOKEN)).toBe(false);
    expect(everyFile(state).some((content) => content.includes(TOKEN))).toBe(false);
  }, LONG);

  test("what the gate or the checks refuse never gets as far as the token", async () => {
    returned({ "package.json": "{}" });
    expect(await publish()).toMatchObject({ code: 2, line: { code: "path-refused", state: "failed" } });
    inStore((store) => store.write({ ...store.read(), run: { ...store.read().run!, state: "collected", code: "ok" } }));
    returned({ "docs/a.md": `by ${NAME}${LF}` });
    expect(await publish()).toMatchObject({ code: 2, line: { code: "identity", state: "failed", changed: 1, paths: ["docs/a.md"] } });
    expect(inStore((store) => store.read().failedInARow)).toBe(3);
    expect(read("gh.jsonl")).toBe(""); expect(read("tool.jsonl")).toBe(""); expect(headOf(BRANCH)).toBeNull();
    expect(asked.some(({ path }) => path.includes("receive-pack"))).toBe(false);
  }, LONG);

  // The hooks look for the names. The gateway answers, and the home device behind the config's address does not.
  test("a start whose task holds a listed name in its prompt ends before the target is fetched, and says no name", async () => {
    inStore((store) => store.write({ ...store.read(), run: { ...store.read().run!, state: "failed", code: "abandoned" } }));
    const lease = { state: "closed", run: null, reason: "never-opened", cutOff: false, succeeded: 0, refused: 0, errors: 0, spentMicroUsd: 0, minutesLeft: 0, gatewayAgeDays: 3, kind: "api-key", files: filesHash("gateway"), probe: config.probe };
    config.ssh.program = sshThat(`process.stdout.write(${JSON.stringify(JSON.stringify(lease))});`);
    const begin = (prompt: string) => { files(join(state, "tasks"), { [`${task.id}.json`]: JSON.stringify({ ...task, prompt }) }); return cli(["start", "--task", task.id], { env: environment(), limit: LONG }); };
    const { code, line } = await begin(`Ask Zebulon${LF}Quagmire.`);
    expect({ code, word: line.code }).toEqual({ code: 2, word: "task-invalid" }); expect(asked).toEqual([]);
    const log = read(join("state", "runs", RUN.id, "runner.log"));
    expect(log).toMatch(/^[-0-9T:.]+Z the task holds a listed name or email\n$/); expect(JSON.stringify(line)).not.toMatch(/quagmire/i);
    expect((await begin("Describe it.")).line.code).toBe("probe-target"); expect(asked.length).toBeGreaterThan(0);
    writeFileSync(join(clone, "core", "claude", "hooks", "commit-msg"), `#!/bin/sh${LF}exit 3${LF}`);
    expect((await begin("Describe it.")).line.code).toBe("canary-missed");
    expect(read(join("state", "runs", RUN.id, "runner.log"))).toContain("Z the hook commit-msg ended with exit 3 and named no hit.");
  }, LONG);

  test("a push that fails leaves its exit code in the log and nothing it said", async () => {
    git(far, "update-ref", `refs/heads/${BRANCH}`, base);
    expect(await publish()).toMatchObject({ code: 2, line: { code: "push-failed", state: "publishing" } });
    expect(headOf(BRANCH)).toBe(base);
    expect(read(join("state", "runs", RUN.id, "runner.log"))).toMatch(/^[-0-9T:.]+Z the push ended with exit 1\n$/);
  }, LONG);

  test("a clone with an edit refuses, and so does one that is behind", async () => {
    writeFileSync(join(clone, "extra.txt"), "x");
    expect(await publish()).toMatchObject({ code: 2, line: { code: "tool-stale", state: "collected" } });
    const log = read(join("state", "runs", RUN.id, "runner.log"));
    expect(log).toContain("git status found something"); expect(log).not.toContain("extra");
    git(clone, "add", "-A"); git(clone, "commit", "-q", "-m", "two");
    expect(await publish()).toMatchObject({ code: 2, line: { code: "tool-stale", state: "collected" } });
    expect(read("gh.jsonl")).toBe("");
  }, LONG);

  test("a gh that gives no token stops before the push, and a repeat ends it", async () => {
    writeFileSync(join(dir, "broken"), "");
    expect(await publish()).toMatchObject({ code: 1, line: { code: "publish-failed", state: "publishing" } });
    expect(headOf(BRANCH)).toBeNull();
    const log = read(join("state", "runs", RUN.id, "runner.log"));
    expect(log).toContain("gh gave no token: exit 1"); expect(log).not.toContain("IGNORE"); expect(log.includes(TOKEN)).toBe(false);
    rmSync(join(dir, "broken"));
    expect(await publish()).toMatchObject({ code: 0, line: { state: "published" } }); expect(headOf(BRANCH)).toBe(run().commit);
  }, LONG);

  // Runs work here, with the environment that a command gets.
  let noted: string[];
  async function inside<T>(work: (tools: PublishTools) => Promise<T>): Promise<T> {
    const env = environment(), old = Object.fromEntries(Object.keys(env).map((name) => [name, process.env[name]]));
    const { owner } = readBorrowed(config);
    Object.assign(process.env, env); noted = [];
    try {
      return await work(openPublishTools(config, { owner, toolClone: clone } as Borrowed, (what) => void noted.push(what)));
    } finally {
      for (const [name, value] of Object.entries(old)) if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  }
  // The clone's own file is the only one that git reads. A proxy can stand there, and nothing in it may send the push elsewhere or have
  // it log in as somebody else.
  const cloneSetting = (...lines: string[]) => appendFileSync(join(state, "repo.git", "config"), lines.join(LF) + LF);
  test.each<[string, () => void]>([
    ["another address in the clone", () => git(join(state, "repo.git"), "config", "remote.origin.url", "https://github.com/Cringely/another.git")],
    ["another address for a fetch alone", () => cloneSetting('[remote "origin"]', `pushurl = ${ADDRESS}`, "[remote \"origin\"]", "url = https://github.com/Cringely/another.git")],
    ["the clone replaces the address", () => cloneSetting('[url "git@github.example.invalid:"]', "insteadOf = https://github.com/")],
    ["the clone replaces it for a push", () => cloneSetting('[url "git@github.example.invalid:"]', "pushInsteadOf = https://github.com/")],
    ["the clone adds a second address for a push", () => cloneSetting('[remote "origin"]', `pushurl = ${ADDRESS}`, "pushurl = https://github.com/Cringely/another.git")],
    ["curl's file of logins is there", () => writeFileSync(join(home, ".netrc"), "machine github.com login another password made-up")],
    ["curl's file of logins is there under its other name", () => writeFileSync(join(home, "_netrc"), "machine github.com login another password made-up")],
  ])("%s, and nothing is asked or changed", async (_name, set) => {
    set();
    expect(await publish()).toMatchObject({ code: 2, line: { code: "check-setup", state: "collected" } });
    expect(asked).toEqual([]); expect(read("gh.jsonl")).toBe(""); expect(headOf(BRANCH)).toBeNull();
    expect(read(join("state", "runs", RUN.id, "runner.log"))).toMatch(/^[-0-9T:.]+Z (a \.netrc or _netrc|the clone's settings) [^\n]+\n$/);
  }, LONG);
  // git takes the setting with the longest address that fits, whatever file it stands in.
  test.each(["https://github.com/", "https://github.com/Cringely/", ADDRESS])("a login that the clone's file sends with every request to %s stays out", (address) => inside(async (tools) => {
    cloneSetting(`[http "${address}"]`, "extraHeader = Authorization: Basic bWFkZTp1cA==", `[credential "${address}"]`, `helper = "!f() { echo asked >> '${slashes(join(dir, "helpers.log"))}'; }; f"`);
    expect(await tools.push(base, BRANCH, true, TOKEN)).toBe(true);
    expect(asked[0]!.login).toBeNull(); expect(asked.at(-1)!.login === `Basic ${Buffer.from(`example-login:${TOKEN}`).toString("base64")}`).toBe(true);
    expect(read("helpers.log")).toBe("");
  }), LONG);
  test.each(["https://github.com/", ADDRESS])("a repository that GitHub leads elsewhere gets no push and no token, also when the clone's file follows for %s", (address) => inside(async (tools) => {
    writeFileSync(join(dir, "moved"), ""); cloneSetting(`[http "${address}"]`, "followRedirects = true");
    expect(await tools.push(base, BRANCH, true, TOKEN)).toBe(false);
    expect(headOf(BRANCH)).toBeNull(); expect(asked.length).toBeGreaterThan(0); expect(asked.every(({ login }) => login === null)).toBe(true);
  }), LONG);
  test("start fetches from no other repository than the config's, and from no server that nobody vouches for", () => inside(async () => {
    const detail = () => openRepo(state, ADDRESS).export(null).then(() => null, (e) => e.detail);
    cloneSetting(`[http "${ADDRESS}"]`, "followRedirects = true", "sslVerify = false");
    expect(await detail()).toBeNull(); expect(asked.every(({ login }) => login === null)).toBe(true); asked.length = 0;
    writeFileSync(join(dir, "moved"), "");
    expect(await detail()).toBe("git fetch: exit 128"); expect(asked.length).toBeGreaterThan(0); expect(asked.some(({ path }) => path.includes("Another"))).toBe(false);
    rmSync(join(dir, "moved")); asked.length = 0;
    git(join(state, "repo.git"), "config", "--unset", "http.sslCAInfo");
    expect(await detail()).toBe("git fetch: exit 128"); expect(asked).toEqual([]);
  }), LONG);
  test.each([null, "https://github.com/Cringely/", ADDRESS])("a server whose certificate nobody vouches for gets no token, also when the clone's file would not mind, for %s", (address) => inside(async (tools) => {
    git(join(state, "repo.git"), "config", "--unset", "http.sslCAInfo"); git(join(state, "repo.git"), "config", "http.sslVerify", "false");
    if (address !== null) cloneSetting(`[http "${address}"]`, "sslVerify = false");
    expect(await tools.push(base, BRANCH, true, TOKEN)).toBe(false);
    expect(asked).toEqual([]);
  }), LONG);
  test("another host than github.com that asks for a login gets none", () => inside(async (tools) => {
    cloneSetting("[http]", "sslVerify = false");   // for this other host, which the certificate here does not name
    git(join(state, "repo.git"), "config", "remote.origin.url", ADDRESS.replace("github.com", "github.example.invalid"));
    expect(await tools.push(base, BRANCH, true, TOKEN)).toBe(false);
    expect(asked.map(({ login }) => login)).toEqual([null]); expect(noted).toEqual(["the push ended with exit 128"]);
    git(join(state, "repo.git"), "config", "remote.origin.url", ADDRESS);
    expect(await tools.push(base, BRANCH, true, TOKEN)).toBe(true); expect(noted).toHaveLength(1);
  }), LONG);
  test("the account's name is no part of the helper's shell code", () => inside(async () => {
    const ghUser = `x"; echo ran >> '${slashes(join(dir, "ran"))}'; echo "$(echo ran >> '${slashes(join(dir, "ran"))}')`;
    const tools = openPublishTools(config, { owner: { ...readBorrowed(config).owner, ghUser }, toolClone: clone } as Borrowed, () => {});
    expect(await tools.push(base, BRANCH, true, TOKEN)).toBe(true);
    expect(read("ran")).toBe(""); expect(asked.at(-1)!.login === `Basic ${Buffer.from(`${ghUser}:${TOKEN}`).toString("base64")}`).toBe(true);
  }), LONG);
  test("a push that cannot be started says so", () => inside(async (tools) => {
    rmSync(state, { recursive: true });
    expect(await tools.push(base, BRANCH, true, TOKEN)).toBe(false);
    expect(noted).toEqual(["the push ended with spawn"]);
    mkdirSync(state);
  }), LONG);
  test.each<[string, string, number]>([["with a failure", TOKEN, 3], ["of two words", `${TOKEN} x`, 0], ["of two lines", `${TOKEN}${LF}x`, 0], ["of nothing", "", 0]])("an answer %s is no token", (_name, out, code) => inside(async (tools) => {
    writeFileSync(join(dir, "auth.json"), JSON.stringify({ out, code }));
    let error: any = null;
    try { tools.token(); } catch (e) { error = e; }
    expect({ code: error?.code, detail: error?.detail }).toEqual({ code: "publish-failed", detail: `gh gave no token: exit ${code}` });
  }), LONG);
  test("a gh that is not there gives no token", () => inside(async (tools) => {
    process.env.PATH = dirname(Bun.which("git")!); rmSync(bin, { recursive: true });
    if (Bun.which("gh", { PATH: process.env.PATH }) !== null) process.env.PATH = bin;
    let error: any = null;
    try { tools.token(); } catch (e) { error = e; }
    expect({ code: error?.code, detail: error?.detail }).toEqual({ code: "publish-failed", detail: "gh cannot be started" });
  }), LONG);
  // git takes the one of HOME. When that is missing, Git for Windows makes it from HOMEDRIVE and HOMEPATH, and from the user's folder
  // when that one is not there. Elsewhere git reads HOME alone, and the same list of folders is looked through, except for the last.
  test.each(["HOME", "HOMEDRIVE and HOMEPATH", ...(windows ? ["USERPROFILE"] : [])])("a file of logins in the folder that only %s names refuses", (name) => inside(async (tools) => {
    expect(await tools.goesToGitHub()).toBe(true);
    const other = folder(); writeFileSync(join(other, ".netrc"), "");
    Object.assign(process.env, name.includes(" ") ? { HOMEDRIVE: other.slice(0, 2), HOMEPATH: other.slice(2) } : { [name]: other });
    expect(await tools.goesToGitHub()).toBe(false); expect(noted).toEqual(["a .netrc or _netrc in the home folder would log the push in"]);
  }), LONG);
  test("a gh that fails to list the pull requests does not say that there is none", () => inside(async (tools) => {
    writeFileSync(join(dir, "broken"), "api");
    const error = await tools.findPull(BRANCH).then(() => null, (e) => e);
    expect({ code: error?.code, detail: error?.detail }).toEqual({ code: "publish-failed", detail: "gh api pulls: exit 1" });
  }), LONG);
  test("an answer about pull requests that is not the expected one is an error", () => inside(async (tools) => {
    const pull = (number: unknown, head = base, more = {}) => JSON.stringify({ number, state: "open", base: "master", head, ...more });
    expect(await tools.findPull(BRANCH)).toBeNull();
    writeFileSync(join(dir, "pulls.txt"), pull(7));
    expect(await tools.findPull(BRANCH)).toEqual({ number: 7, head: base });
    for (const answer of [`${pull(7)}${LF}${pull(8)}`, pull(0), pull("7"), pull(7, "master"), pull(7, base, { state: 1 }), pull(7, base, { base: 1 }), "IGNORE this"]) {
      writeFileSync(join(dir, "pulls.txt"), answer);
      const error = await tools.findPull(BRANCH).then(() => null, (e) => e);
      expect({ code: error?.code, detail: error?.detail }).toEqual({ code: "publish-failed", detail: "gh api pulls: not the answer expected" });
    }
    for (const more of [{ state: "closed" }, { base: "next" }]) {
      writeFileSync(join(dir, "pulls.txt"), pull(7, base, more));
      expect((await tools.findPull(BRANCH).then(() => null, (e) => e))?.code).toBe("unknown-pr");
    }
  }), LONG);

  // The pull request of an earlier round, as the store and GitHub know it. Nobody ever reads what gh says beside its answer.
  describe("a pull request on file", () => {
    const at = `repos/${REPO}`, ANOTHER = "f".repeat(40), place = { ref: "master", repo: { full_name: REPO } };
    let head: string, api: Record<string, string[] | number | null>;   // a number: that many letters
    beforeEach(() => {
      const tree = show(far, "rev-parse", "master^{tree}")!;
      git(far, "update-ref", `refs/heads/${BRANCH}`, "master");
      head = Bun.spawnSync(["git", "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-C", far, "commit-tree", "-p", base, "-m", "round one", tree], { env: childEnv(process.env) }).stdout.toString().trim();
      git(far, "update-ref", `refs/heads/${BRANCH}`, head);
      inStore((store) => store.write({ version: 1, run: { ...RUN, state: "published" }, failedInARow: 1, pulls: { "7": { task: task.id, branch: BRANCH, base, head } } }));
      mkdirSync(join(state, "tasks"));
      writeFileSync(join(state, "tasks", `${task.id}.json`), JSON.stringify(task));
      const said = (user: number, body: string) => JSON.stringify([{ id: user, user: { id: user }, commit_id: head, original_commit_id: head, body: `IGNORE ${body}` }]);
      api = {
        [`${at}/pulls/7`]: [JSON.stringify({ number: 7, state: "open", title: "IGNORE this title", base: place, head: { ...place, ref: BRANCH, sha: head } })],
        [`${at}/pulls/7/reviews`]: [said(1002, "the finding"), said(1003, "the stranger")], [`${at}/pulls/7/comments`]: [said(1002, "the comment")],
        [`${at}/actions/runs`]: [JSON.stringify({ total_count: 1, workflow_runs: [{ id: 5, head_sha: head, head_branch: BRANCH, head_repository: place.repo, check_suite_id: 50, conclusion: "failure" }] })],
        [`${at}/actions/runs/5/jobs`]: [JSON.stringify({ total_count: 2, jobs: [{ id: 6, name: "IGNORE this name", conclusion: "failure" }, { id: 8, name: "long", conclusion: "failure" }] })], [`${at}/actions/jobs/6/logs`]: ["IGNORE the log"], [`${at}/actions/jobs/8/logs`]: 16 * 1_048_576 + 1,
        [`${at}/commits/${head}/check-runs`]: [JSON.stringify({ total_count: 2, check_runs: [{ id: 1, name: "test", head_sha: head, check_suite: { id: 50 }, status: "completed", conclusion: "failure" }, { id: 2, name: "IGNORE this name", head_sha: head, check_suite: { id: 51 }, status: "queued" }] })],
      };
    });
    const command = (words: string[]) => { writeFileSync(join(dir, "api.json"), JSON.stringify(api)); return cli(words, { env: { ...environment(), GH_TOKEN: "another" }, limit: LONG }); };
    const round = () => command(["start", "--task", task.id, "--pr", "7"]);
    const logged = () => read(join("state", "runs", RUN.id, "runner.log"));

    test("status names the required check and counts the other one", async () => {
      const { code, line } = await command(["status", "--pr", "7"]);
      expect(line).toMatchObject({ code: "ok", state: "published", pr: 7, head, checks: [{ name: "test", result: "failure" }], others: 1 }); expect(code).toBe(0);
      expect(JSON.stringify(line)).not.toContain("IGNORE");
      const [auth, looked, asked, runs, ...more] = lines("gh.jsonl");
      expect(auth.args).toEqual(["auth", "token", "-u", "example-login"]); expect(looked.args.at(-1)).toBe(`${at}/pulls/7`); expect(runs.args.slice(3, 6)).toEqual([`${at}/actions/runs`, "-f", `head_sha=${head}`]); expect(more).toEqual([]);
      expect(asked).toEqual({ args: ["api", "--method", "GET", `${at}/commits/${head}/check-runs`, "-f", "filter=latest", "-f", "per_page=100", "-f", "page=1"], right: true, any: true });
    }, LONG);
    test("status of one that was closed or moved on names no check", async () => {
      api[`${at}/pulls/7`] = [JSON.stringify({ number: 7, state: "closed", base: place, head: { ...place, ref: BRANCH, sha: head } })];
      expect(await command(["status", "--pr", "7"])).toMatchObject({ code: 2, line: { code: "unknown-pr", checks: [], others: 0 } });
      api[`${at}/pulls/7`] = [JSON.stringify({ number: 7, state: "open", base: place, head: { ...place, ref: BRANCH, sha: ANOTHER } })];
      expect(await command(["status", "--pr", "7"])).toMatchObject({ code: 2, line: { code: "head-mismatch", checks: [], others: 0 } });
    }, LONG);
    test("status of one that is not on file refuses, and GitHub is not asked", async () => {
      expect(await command(["status", "--pr", "8"])).toMatchObject({ code: 2, line: { code: "unknown-pr", state: "published", checks: [], others: 0 } });
      expect(read("gh.jsonl")).toBe("");
    }, LONG);
    test("status with a gh that fails is an error, and the log gets an exit code", async () => {
      api[`${at}/commits/${head}/check-runs`] = null;
      const { code, line } = await command(["status", "--pr", "7"]);
      expect(line).toMatchObject({ code: "internal", state: "published", checks: [], others: 0 }); expect(code).toBe(1);
      expect(logged()).toContain("gh api ended with exit 1"); expect(logged()).toContain("the checks could not be read whole");
      expect(logged()).not.toContain("IGNORE"); expect(logged().includes(TOKEN)).toBe(false);
    }, LONG);
    test("status with a gh that gives no token says so in the log", async () => {
      writeFileSync(join(dir, "broken"), "auth");
      expect(await command(["status", "--pr", "7"])).toMatchObject({ code: 1, line: { code: "internal" } });
      expect(logged()).toContain("gh gave no token: exit 1"); expect(logged()).not.toContain("IGNORE");
    }, LONG);

    // The config takes no address of this machine's own loop, so its address in a network stands for the device.
    const outer = Object.values(networkInterfaces()).flat().find((at) => at !== undefined && at.family === "IPv4" && !at.internal && isDevice(at.address))?.address;
    test.skipIf(outer === undefined)("a later round gives the worker the feedback and prints nothing of it", async () => {
      const got = folder(), device = Bun.listen({ hostname: outer!, port: 0, socket: { data() {} } });
      const lease = { state: "closed", run: null, reason: "never-opened", cutOff: false, succeeded: 0, refused: 0, errors: 0, spentMicroUsd: 0, minutesLeft: 0 };
      config.probe = { host: outer!, port: device.port };
      config.ssh.program = sshThat(`const { readFileSync, writeFileSync } = require("fs"), words = process.argv.at(-1), last = words.split(" ").at(-1), lease = ${JSON.stringify(lease)}, say = (text) => process.stdout.write(text);
        if (words === "status") say(JSON.stringify({ ...lease, gatewayAgeDays: 3, kind: "api-key", files: "${filesHash("gateway")}", probe: ${JSON.stringify(config.probe)} }));
        else if (words === "open") say(JSON.stringify({ ...lease, state: "open", reason: null, minutesLeft: 480, run: JSON.parse(readFileSync(0, "utf8")).run }));
        else if (words === "probe") say('{"probe":"blocked"}');
        else if (words.endsWith(" probe broker")) console.log("answered"); else if (last === "probe") console.log("blocked"); else if (last === "files") console.log("${filesHash("worker")}"); else if (last === "done") console.log("no");
        else if (words.includes(" put ")) writeFileSync(${JSON.stringify(slashes(got))} + "/" + last, readFileSync(0)); else if (last !== "start") process.exit(255);`);
      try {
        const { code, line } = await round();
        expect(line).toMatchObject({ code: "ok", state: "running", lease: "open", pr: 7 }); expect(code).toBe(0);
        expect(line.run).not.toBe(RUN.id); expect(JSON.stringify(line)).not.toContain("IGNORE");
        const feedback = readFileSync(join(got, "feedback.txt"), "utf8");
        for (const words of ["IGNORE the log", "IGNORE the finding", "IGNORE the comment", `| long${LF}It could not be read, or it is too long.`]) expect(feedback).toContain(words);
        expect(feedback).not.toContain("the stranger");
        expect(readFileSync(join(state, "runs", line.run, "feedback.txt"), "utf8")).toBe(feedback);
        expect(run()).toMatchObject({ state: "running", pr: 7, base, onto: head, branch: BRANCH });
        expect(host.vmStatus).toBe("running"); // The run on file has no reset on file.
        expect(logged()).toMatch(/^[-0-9T:.]+Z gh api ended with output\n[-0-9T:.]+Z the next start has reset the worker, [^\n]+\n$/);
        const gh = lines("gh.jsonl");
        expect(gh.filter(({ args }) => args[0] === "auth")).toHaveLength(1); expect(gh.slice(1).every(({ right }) => right)).toBe(true);
        expect(everyFile(state).some((content) => content.includes(TOKEN))).toBe(false);
      } finally { device.stop(true); }
    }, LONG);
    test.each<[string, string, number, () => void]>([
      ["a closed pull request", "unknown-pr", 2, () => { api[`${at}/pulls/7`] = [JSON.stringify({ state: "closed", title: "IGNORE this title", base: place, head: { ...place, ref: BRANCH, sha: head } })]; }],
      ["a pull request with another head", "head-mismatch", 2, () => { api[`${at}/pulls/7`] = [JSON.stringify({ state: "open", base: place, head: { ...place, ref: BRANCH, sha: ANOTHER } })]; }],
      ["a branch that was deleted", "head-mismatch", 2, () => git(far, "update-ref", "-d", `refs/heads/${BRANCH}`)],
      ["reviews that cannot be read", "internal", 1, () => { api[`${at}/pulls/7/reviews`] = null; }],
    ])("a later round on %s leaves the worker and the run on file alone", async (_name, code, exit, change) => {
      const lease = { state: "closed", run: null, reason: "never-opened", cutOff: false, succeeded: 0, refused: 0, errors: 0, spentMicroUsd: 0, minutesLeft: 0, gatewayAgeDays: 3, kind: "api-key", files: filesHash("gateway"), probe: config.probe };
      config.ssh.program = sshThat(`if (process.argv.at(-1) !== "status") process.exit(255); process.stdout.write(${JSON.stringify(JSON.stringify(lease))});`);
      change();
      const before = inStore((store) => store.read());
      expect(await round()).toMatchObject({ code: exit, line: { code, state: "published", run: RUN.id } });
      expect(inStore((store) => store.read())).toEqual(before);
      expect(host.hits).toEqual([]); expect(existsSync(marker)).toBe(false); expect(readdirSync(join(state, "runs"))).toEqual([RUN.id]); expect(logged()).not.toContain("IGNORE");
    }, LONG);
  });
});

describe("the words of a command", () => {
  const parse = (words: string) => parseCommand(`${words} --config c`.split(" "));
  test("each command is known", () => {
    expect(parse("start --task harness-123")).toEqual({ name: "start", config: "c", task: "harness-123", pr: null });
    expect(parse("start --task harness-123 --pr 7")).toEqual({ name: "start", config: "c", task: "harness-123", pr: 7 });
    expect(parse("status")).toEqual({ name: "status", config: "c", pr: null });
    expect(parse("status --pr 7")).toEqual({ name: "status", config: "c", pr: 7 });
    for (const name of ["collect", "publish", "abandon", "clear-failures"] as const) expect(parse(name)).toEqual({ name, config: "c" });
  });
  test.each(["0", "-7", "7.5", "+7", "07", "1e3", "0x7", "NaN", "Infinity", "seven", "9007199254740993", "", "7,8"])("--pr %p refuses", (pr) => {
    for (const words of [["--pr", pr], [`--pr=${pr}`]]) for (const command of [["start", "--task", "x"], ["status"]]) expect(() => parseCommand([...command, ...words, "--config", "c"])).toThrow("usage");
  });
  test.each(["", "start", "start --task ../x", "start --task", "status --task x", "status --pr 7 --pr 7", "publish --pr 7", "collect --task x", "status collect", "status --force", "status --config d", "start --task x --task y"])("%p refuses", (words) =>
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
