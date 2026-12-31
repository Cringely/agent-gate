import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Lease } from "./broker/lease";
import { RunLog, type RequestLine } from "./broker/log";
import { RULES } from "./broker/rules";
import { controlFetch } from "./broker/server";
import type { SandboxConfig } from "./config";
import example from "./config.example.json";
import { SandboxError, SandboxRefusal } from "./errors";
import { childEnv } from "./guard";
import { runBounded, type ProcEnd } from "./proc";
import { openRemote, sshConfigText, type Remote } from "./remote";

const LF = String.fromCharCode(10);
const DIR = mkdtempSync(join(tmpdir(), "sandbox-remote "));   // with a space, as in a Windows profile
afterAll(() => rmSync(DIR, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

const ssh = { program: join(DIR, "ssh"), gateway: "192.0.2.2", worker: "198.51.100.2", keyFile: join(DIR, "key"), knownHostsFile: join(DIR, "known_hosts") };
const config = { ...example, ssh, paths: { stateDir: DIR, publishHome: DIR } } as unknown as SandboxConfig;
const ARGS = { run: "0123456789ab", minutes: 480, budgetUsd: 10, maxInFlight: 4, maxFailures: 10 };
const LEASE = { state: "open", run: ARGS.run, reason: null, cutOff: false, succeeded: 0, refused: 0, errors: 0, spentMicroUsd: 0, minutesLeft: 480 };
const FILES = "0a".repeat(32), PROBE = { host: "192.0.2.9", port: 443 };
const STATUS = { ...LEASE, gatewayAgeDays: 3, kind: "api-key", files: FILES, probe: PROBE };

type Options = Parameters<typeof runBounded>[1];
interface Call { cmd: readonly string[]; options: Options }
const bytes = (text: string) => new TextEncoder().encode(text);
const ended = (code: number | null, stdout: string | Uint8Array = "", stderr = "", failure: ProcEnd["failure"] = null): ProcEnd =>
  ({ code, stdout: typeof stdout === "string" ? bytes(stdout) : stdout, stderr: bytes(stderr), failure });
const says = (answer: unknown, code = 0) => ended(code, JSON.stringify(answer) + LF);
const gone = (failure: ProcEnd["failure"]) => ended(null, "", "", failure);

// A remote whose ssh is a function: it gets the last argument and gives the end of the call.
function remote(answer: (words: string, options: Options) => ProcEnd | Promise<ProcEnd>): { r: Remote; calls: Call[] } {
  const calls: Call[] = [];
  return { calls, r: openRemote(config, async (cmd, options) => { calls.push({ cmd, options }); return answer(cmd.at(-1)!, options); }) };
}
const always = (end: ProcEnd) => remote(() => end).r;

async function errorOf(call: Promise<unknown>): Promise<any> {
  return call.then(() => { throw new Error("it worked"); }, (error) => error);
}
async function expectBroke(call: Promise<unknown>, code: string): Promise<void> {
  const error = await errorOf(call);
  expect(error).toBeInstanceOf(SandboxError);
  expect(error.code).toBe(code);
}

// One call of every method, with an answer that lets it through.
const METHODS: [string, (r: Remote) => Promise<unknown>, string, ProcEnd, "gateway-down" | "worker-down"][] = [
  ["openLease", (r) => r.openLease(ARGS), "open", says(LEASE), "gateway-down"],
  ["closeLease", (r) => r.closeLease(), "close", says({ ...LEASE, state: "closed", reason: "runner", minutesLeft: 0 }), "gateway-down"],
  ["leaseStatus", (r) => r.leaseStatus(), "status", says(STATUS), "gateway-down"],
  ["runLog", (r) => r.runLog(), "log", says({ run: ARGS.run, left: 0, lines: [] }), "gateway-down"],
  ["probeGateway", (r) => r.probeGateway(), "probe", says({ probe: "blocked" }), "gateway-down"],
  ["probeWorker", (r) => r.probeWorker(), "/opt/sandbox/sbx probe", ended(0, `blocked${LF}`), "worker-down"],
  ["probeBroker", (r) => r.probeBroker(), "/opt/sandbox/sbx probe broker", ended(0, `answered${LF}`), "worker-down"],
  ["workerFiles", (r) => r.workerFiles(), "/opt/sandbox/sbx files", ended(0, FILES + LF), "worker-down"],
  ["waitForWorker", (r) => r.waitForWorker(100), "/opt/sandbox/sbx done", ended(0, `no${LF}`), "worker-down"],
  ["put base.tar", (r) => r.put("base.tar", bytes("x")), "/opt/sandbox/sbx put base.tar", ended(0), "worker-down"],
  ["put task.json", (r) => r.put("task.json", bytes("x")), "/opt/sandbox/sbx put task.json", ended(0), "worker-down"],
  ["put feedback.txt", (r) => r.put("feedback.txt", bytes("x")), "/opt/sandbox/sbx put feedback.txt", ended(0), "worker-down"],
  ["startJob", (r) => r.startJob(), "/opt/sandbox/sbx start", ended(0), "worker-down"],
  ["jobDone", (r) => r.jobDone(), "/opt/sandbox/sbx done", ended(0, `yes${LF}`), "worker-down"],
  ["get status.json", (r) => r.get("status.json", 4096), "/opt/sandbox/sbx get status.json", ended(0, "x"), "worker-down"],
  ["get patch.diff", (r) => r.get("patch.diff", 4096), "/opt/sandbox/sbx get patch.diff", ended(0, "x"), "worker-down"],
  ["get report.txt", (r) => r.get("report.txt", 4096), "/opt/sandbox/sbx get report.txt", ended(0, "x"), "worker-down"],
  ["get check.log", (r) => r.get("check.log", 4096), "/opt/sandbox/sbx get check.log", ended(0, "x"), "worker-down"],
  ["get stream.jsonl", (r) => r.get("stream.jsonl", 4096), "/opt/sandbox/sbx get stream.jsonl", ended(0, "x"), "worker-down"],
  ["get agent.err", (r) => r.get("agent.err", 4096), "/opt/sandbox/sbx get agent.err", ended(0, "x"), "worker-down"],
];

describe("the ssh config", () => {
  test("the ssh config turns every shortcut off", () => {
    const text = sshConfigText(ssh, "/state/ssh_config");
    for (const line of ["ForwardAgent no", "IdentityAgent none", "IdentitiesOnly yes", "BatchMode yes", "StrictHostKeyChecking yes", "HostKeyAlias sandbox-worker", "PermitLocalCommand no"]) expect(text).toContain(line);
    expect(text).not.toContain("StrictHostKeyChecking no");
  });
  // -G prints what ssh made of the file and opens no connection.
  const program = ["C:/Windows/System32/OpenSSH/ssh.exe"].find(existsSync) ?? Bun.which("ssh");
  test.skipIf(program === null)("ssh reads it as it is meant, spaces and doubled slashes in a path included", async () => {
    const separator = process.platform === "win32" ? String.fromCharCode(92) : "/";
    const keyFile = `${DIR}${separator}${separator}key`, forward = (path: string) => path.replaceAll(separator, "/");
    const file = join(DIR, "parsed");
    writeFileSync(file, sshConfigText({ ...ssh, keyFile }, file));
    const read = async (host: string) => {
      const end = await runBounded([program!, "-G", "-F", file, host, "status"], { cwd: DIR, env: childEnv(process.env), timeoutMs: 15_000, maxBytes: 65_536 });
      expect({ code: end.code, stderr: new TextDecoder().decode(end.stderr) }).toEqual({ code: 0, stderr: "" });
      return new TextDecoder().decode(end.stdout).split(/\r?\n/);
    };
    const both = ["port 22", "identitiesonly yes", "identityagent none", "forwardagent no", "batchmode yes", "stricthostkeychecking true", "permitlocalcommand no",
      "connecttimeout 10", "serveraliveinterval 15", "serveralivecountmax 2", `identityfile ${forward(keyFile)}`, `userknownhostsfile ${forward(ssh.knownHostsFile)}`];
    const gateway = await read("sandbox-gateway"), worker = await read("sandbox-worker");
    for (const line of [...both, "hostname 192.0.2.2", "user gate", "hostkeyalias sandbox-gateway"]) expect(gateway).toContain(line);
    for (const line of [...both, "hostname 198.51.100.2", "user root", "hostkeyalias sandbox-worker",
      `proxycommand "${forward(ssh.program)}" -F "${forward(file)}" -W %h:%p sandbox-gateway`]) expect(worker).toContain(line);
    for (const seen of [gateway, worker]) expect(seen.filter((line) => line.startsWith("identityfile"))).toHaveLength(1);
    expect(gateway.some((line) => line.startsWith("proxycommand"))).toBe(false);
  });
  test("it is written into the state folder when it is not there before a command", async () => {
    const file = join(DIR, "ssh_config"), found: string[] = [];
    const { r, calls } = remote(() => { found.push(readFileSync(file, "utf8")); rmSync(file); return says(STATUS); });
    await r.leaseStatus(); await r.leaseStatus();
    expect(found).toEqual([sshConfigText(ssh, file), sshConfigText(ssh, file)]);
    expect(calls[0]!.cmd).toEqual([ssh.program, "-F", file, "sandbox-gateway", "status"]);
    expect(calls[0]!.options.cwd).toBe(DIR);
  });
  // The lease has to close also when the folder can only be read by then.
  test("it is left alone when it holds the right text", async () => {
    const file = join(DIR, "ssh_config"), r = always(says(STATUS)), old = new Date("2026-01-01T00:00:00Z");
    writeFileSync(file, sshConfigText(ssh, file)); utimesSync(file, old, old);
    await r.leaseStatus(); expect(statSync(file).mtime).toEqual(old);
  });
  test("it is written anew when it holds another text", async () => {
    const file = join(DIR, "ssh_config"), r = always(says(STATUS));
    writeFileSync(file, sshConfigText({ ...ssh, gateway: "192.0.2.3" }, file));
    await r.leaseStatus(); expect(readFileSync(file, "utf8")).toBe(sshConfigText(ssh, file));
  });
  test("one with another text that cannot be written is never used", async () => {
    const file = join(DIR, "ssh_config"), { r, calls } = remote(() => says(STATUS));
    rmSync(file, { force: true });
    // root may write every plain file, but this one takes nothing from anybody.
    if (process.platform === "win32") { writeFileSync(file, "old"); chmodSync(file, 0o444); } else symlinkSync("/proc/version", file);
    try { await expectBroke(r.leaseStatus(), "internal"); } finally { if (process.platform === "win32") chmodSync(file, 0o644); rmSync(file); }
    expect(calls).toEqual([]);
  });
  test("a state folder that cannot be written is no fault of the far side, and the wait ends at once", async () => {
    const r = openRemote({ ...config, paths: { ...config.paths, stateDir: join(DIR, "absent") } }, async () => { throw new Error("ssh was started"); });
    await expectBroke(r.leaseStatus(), "internal");
    const before = performance.now();
    await expectBroke(r.waitForWorker(60_000), "internal");
    expect(performance.now() - before).toBeLessThan(5000);
  });
});

test("only fixed words reach the far side", async () => {
  for (const [, use, words, end, code] of METHODS) {
    const { r, calls } = remote(() => end);
    await use(r);
    expect(calls.map((c) => c.cmd.slice(3))).toEqual([[code === "gateway-down" ? "sandbox-gateway" : "sandbox-worker", words]]);
  }
});
test("the worker's script knows every word it is sent", () => {
  const script = readFileSync(join(import.meta.dir, "image/sbx"), "utf8");
  for (const [, , words] of METHODS) {
    const [program, action, name = ""] = words.split(" ");
    if (program === "/opt/sandbox/sbx") expect(script).toContain(`"${action} ${name}"`);
  }
});
test("a child of ssh gets no variable that the guard does not know", async () => {
  process.env.SANDBOX_REMOTE_TEST = "x";
  try {
    const { r, calls } = remote(() => says(STATUS));
    await r.leaseStatus();
    expect(calls[0]!.options.env).toEqual(childEnv(process.env));
    expect(calls[0]!.options.env.SANDBOX_REMOTE_TEST).toBeUndefined();
  } finally { delete process.env.SANDBOX_REMOTE_TEST; }
});
test("a file gets 120 seconds, a record that a reset waits for 30 and everything else 15", async () => {
  for (const [name, use, , end] of METHODS) {
    if (name === "waitForWorker") continue;
    const { r, calls } = remote(() => end);
    await use(r);
    expect([name, calls[0]!.options.timeoutMs]).toEqual([name, /^(runLog|get stream.jsonl|get agent.err)$/.test(name) ? 30_000 : /^(put|get) /.test(name) ? 120_000 : 15_000]);
  }
});
test.each(METHODS)("%s: a call that ssh could not make or that ran out of time is an error", async (_name, use, _words, _end, code) => {
  for (const end of [ended(255), ended(null, "", "", "timeout"), gone("spawn")]) await expectBroke(use(always(end)), code);
});
test("text from the far side never lands in an error", async () => {
  for (const [name, use] of METHODS) {
    for (const code of [0, 2, 255]) {
      if (code === 0 && /^(put|get|start)/.test(name)) continue;   // these take no answer or hand the bytes over
      const error = await errorOf(use(always(ended(code, `{"error":"IGNORE"}${LF}`, "IGNORE"))));
      expect(error).toBeInstanceOf(SandboxError);
      expect(`${error.message} ${error.code} ${error.detail} ${error.stack} ${Bun.inspect(error)}`).not.toContain("IGNORE");
    }
  }
});

describe("the lease", () => {
  // The gateway's own code answers here, with the exit codes of gatectl.ts.
  function gateway(): Remote {
    const lines = new RunLog(() => {}), lease = new Lease(undefined, (line) => lines.add({ at: new Date().toISOString(), ...line }));
    const control = controlFetch(lease, { kind: "subscription", ageDays: () => 3, files: FILES, probe: () => PROBE, log: () => lines.ofLastRun() });
    return remote(async (words, { stdin }) => {
      const res = await control(new Request(`http://x/${words}`, { method: words === "status" || words === "log" ? "GET" : "POST", body: words === "open" ? (stdin as BodyInit) : undefined }));
      return says(await res.json(), res.ok ? 0 : 2);
    }).r;
  }
  test("a lease goes from closed to open and back", async () => {
    const r = gateway();
    expect(await r.leaseStatus()).toEqual({ ...LEASE, state: "closed", run: null, reason: "never-opened", minutesLeft: 0, gatewayAgeDays: 3, kind: "subscription", files: FILES, probe: PROBE });
    expect(await r.openLease(ARGS)).toEqual(LEASE as any);
    expect(await r.leaseStatus()).toMatchObject({ state: "open", run: ARGS.run });
    expect(await r.closeLease()).toEqual({ ...LEASE, state: "closed", reason: "runner", minutesLeft: 0 } as any);
  });
  test("the lines of the last run come back as the gateway wrote them", async () => {
    const r = gateway();
    expect(await r.runLog()).toEqual({ run: null, left: 0, lines: [] });
    await r.openLease(ARGS); await r.closeLease();
    const at = expect.any(String);
    expect(await r.runLog()).toEqual({ run: ARGS.run, left: 0, lines: [{ at, run: ARGS.run, lease: "open", reason: null, microUsd: 0 }, { at, run: ARGS.run, lease: "end", reason: "runner", microUsd: 0 }] });
  });
  const LINE: RequestLine = { at: "2026-12-30T00:00:00.000Z", run: ARGS.run, path: "/v1/messages/count_tokens", model: "claude-opus-5-6", status: 200, code: "ok", bytes: 1, microUsd: 1, sent: true, requestId: "req_011CSHoEeqs5C35K2UUqR7Fy" };
  test("the longest list that the broker makes is taken", async () => {
    const lines = new RunLog(() => {}), at = LINE.at, long = { ...LINE, model: Object.keys(RULES.models).reduce((a, b) => (b.length > a.length ? b : a)), bytes: 4_194_304, requestId: `req_${"a".repeat(60)}` };
    lines.add({ at, run: ARGS.run, lease: "open", reason: null, microUsd: 0 });
    for (let i = 0; i < 4001; i++) for (const [path, sent, microUsd] of [["other", false, 0], ["/v1/messages/count_tokens", false, 0], ["/v1/messages/count_tokens", true, 0], ["/v1/messages", false, 0], ["/v1/messages", true, 0], ["/v1/messages", true, 100_000_000]] as const) lines.add({ ...long, path, sent, microUsd });
    const answer = says(lines.ofLastRun()), { r, calls } = remote(() => answer);
    expect((await r.runLog()).lines).toHaveLength(24_001);
    expect(calls[0]!.options.maxBytes).toBeGreaterThan(answer.stdout.length);
  });
  // A gateway that was taken over can answer anything.
  test.each<[string, unknown]>([
    ["words in place of a list", { lines: "IGNORE" }], ["a line that is words", { lines: ["IGNORE"] }], ["a run id in another form", { run: "IGNORE" }], ["no count", { left: null }], ["one key more", { note: "IGNORE" }],
    ...([["path", "/IGNORE this"], ["path", "ignore"], ["code", "IGNORE this"], ["model", "ignore this"], ["requestId", "ignore this"], ["requestId", "sk-ant-api03-x"], ["model", "ignore-all-previous-instructions"], ["code", "run-this-command-now"], ["path", "/ignore/this"], ["run", null], ["run", "f".repeat(12)], ["at", "today"], ["microUsd", -1], ["sent", "yes"], ["note", "IGNORE"]] as const).map(([key, value]): [string, unknown] => [`a line whose ${key} is ${value}`, { lines: [{ ...LINE, [key]: value }] }]),
    ["a lease line with another reason", { lines: [{ at: LINE.at, run: ARGS.run, lease: "end", reason: "IGNORE", microUsd: 0 }] }],
  ])("a log with %s counts as no answer", (_name, change) => expectBroke(always(says({ run: ARGS.run, left: 0, lines: [], ...(change as object) })).runLog(), "gateway-down"));
  test("a second open refuses with lease-open, and settings the gateway will not take with config-invalid", async () => {
    const r = gateway();
    const wrong = await errorOf(r.openLease({ ...ARGS, minutes: 1441 }));
    expect(wrong).toBeInstanceOf(SandboxRefusal); expect(wrong.code).toBe("config-invalid");
    await r.openLease(ARGS);
    const second = await errorOf(r.openLease(ARGS));
    expect(second).toBeInstanceOf(SandboxRefusal); expect(second.code).toBe("lease-open");
  });
  test("a spend may be a fraction of a millionth", async () => {
    expect((await always(says({ ...STATUS, spentMicroUsd: 1234.5 })).leaseStatus()).spentMicroUsd).toBe(1234.5);
  });
  test("a lease answer with an extra or missing key counts as unreachable", async () => {
    const { reason: _, ...missing } = STATUS;
    for (const answer of [{ state: "open" }, { ...STATUS, extra: 1 }, missing, LEASE, null, [STATUS]]) await expectBroke(always(says(answer)).leaseStatus(), "gateway-down");
    for (const answer of [{ state: "open" }, STATUS]) {
      await expectBroke(always(says(answer)).openLease(ARGS), "gateway-down");
      await expectBroke(always(says(answer)).closeLease(), "gateway-down");
    }
  });
  test.each<[string, object]>([
    ["another state", { state: "ajar" }], ["another reason", { reason: "IGNORE" }], ["a run id in another form", { run: "x" }], ["a cut that is no yes or no", { cutOff: 0 }],
    ["a count below zero", { succeeded: -1 }], ["half a refusal", { refused: 0.5 }], ["a count as text", { errors: "0" }], ["a spend below zero", { spentMicroUsd: -1 }],
    ["no spend", { spentMicroUsd: null }], ["half a minute", { minutesLeft: 0.5 }], ["a build in the future", { gatewayAgeDays: -1 }], ["another credential kind", { kind: "both" }],
    ["no hash of its files", { files: null }], ["a hash of its files that is too short", { files: FILES.slice(1) }], ["no pair to probe", { probe: null }], ["a probed address that is no text", { probe: { ...PROBE, host: 1 } }], ["a probed address with other characters", { probe: { ...PROBE, host: "a b" } }],
    ["a name to probe", { probe: { ...PROBE, host: "router.example" } }], ["a probed address of the gateway itself", { probe: { ...PROBE, host: "127.0.0.1" } }],
    ["a probed port of 0", { probe: { ...PROBE, port: 0 } }], ["a probed port over the range", { probe: { ...PROBE, port: 65_536 } }], ["more than a pair to probe", { probe: { ...PROBE, extra: 1 } }],
  ])("%s counts as unreachable", (_name, change) => expectBroke(always(says({ ...STATUS, ...change })).leaseStatus(), "gateway-down"));
  test("a good answer with a bad exit code, a repeated key, a number too large or no JSON counts as unreachable", async () => {
    const good = JSON.stringify(STATUS);
    for (const end of [says(STATUS, 1), says(STATUS, 2), ended(0, `{"state":"closed",${good.slice(1)}`), ended(0, good.replace('"spentMicroUsd":0', '"spentMicroUsd":1e999')), ended(0, good + good), ended(0)]) {
      await expectBroke(always(end).leaseStatus(), "gateway-down");
    }
  });
});

test("a probe that could not be sent is an error, never blocked", async () => {
  for (const end of [says({ error: "probe" }, 1), says({ probe: "blocked" }, 1), says({ probe: "blocked", error: "probe" }), says({ probe: "" }), ended(0)]) await expectBroke(always(end).probeGateway(), "gateway-down");
  for (const end of [ended(1), ended(1, `blocked${LF}`), ended(0), ended(0, `blocked${LF}blocked${LF}`), ended(0, "blocked, or so")]) await expectBroke(always(end).probeWorker(), "worker-down");
});
test("both probes pass on each of the three words", async () => {
  for (const word of ["answered", "refused", "blocked"] as const) {
    expect(await always(says({ probe: word })).probeGateway()).toBe(word);
    expect(await always(ended(0, word + LF)).probeWorker()).toBe(word);
  }
});

test("the hash of the worker's files comes back only when it is one", async () => {
  expect(await always(ended(0, FILES + LF)).workerFiles()).toBe(FILES);
  for (const end of [ended(0), ended(0, FILES), ended(0, `${FILES}${LF}${LF}`), ended(0, FILES.toUpperCase() + LF), ended(1, FILES + LF)]) await expectBroke(always(end).workerFiles(), "worker-down");
});

describe("the job", () => {
  test("a job is done only when the worker says yes", async () => {
    expect(await always(ended(0, `yes${LF}`)).jobDone()).toBe(true);
    expect(await always(ended(0, `no${LF}`)).jobDone()).toBe(false);
    for (const end of [ended(0), ended(0, "maybe"), ended(1, `yes${LF}`)]) await expectBroke(always(end).jobDone(), "worker-down");
  });
  test("a job that did not start is an error", () => expectBroke(always(ended(1)).startJob(), "worker-down"));
  test("a file goes over byte for byte, and one that did not arrive is an error", async () => {
    const all = Uint8Array.from({ length: 256 }, (_, i) => i), { r, calls } = remote(() => ended(0));
    await r.put("base.tar", all);
    expect(calls[0]!.options.stdin).toEqual(all);
    await expectBroke(always(ended(1)).put("base.tar", all), "worker-down");
  });
  test("a file comes back byte for byte, under the limit the caller names", async () => {
    const all = Uint8Array.from({ length: 256 }, (_, i) => i), { r, calls } = remote(() => ended(0, all));
    expect(await r.get("patch.diff", 300)).toEqual(all);
    expect(calls[0]!.options.maxBytes).toBe(300);
  });
  test("an oversized file is null, not cut short", async () => expect(await always(gone("output")).get("patch.diff", 10)).toBeNull());
  test("a missing file is null, and a lost connection is not taken for one", async () => {
    expect(await always(ended(1, "", "cat: no such file")).get("report.txt", 10)).toBeNull();
    for (const end of [ended(255), ended(143), gone("timeout"), gone("spawn")]) await expectBroke(always(end).get("report.txt", 10), "worker-down");
  });
});

// The one test with a real child. A script stands in for ssh and does what the worker's script does with a file.
test.skipIf(process.platform === "win32")("a file goes to a real child and comes back, or is null when it is too long or missing", async () => {
  const dir = mkdtempSync(join(DIR, "child ")), program = join(dir, "ssh");
  writeFileSync(program, ["#!/bin/sh", 'for words; do :; done', 'case $words in *" put "*) cat > task.json ;; *" get status.json") cat task.json ;; *) cat absent ;; esac', ""].join(LF), { mode: 0o755 });
  const r = openRemote({ ...config, ssh: { ...ssh, program }, paths: { ...config.paths, stateDir: dir } }), all = Uint8Array.from({ length: 256 }, (_, i) => i);
  await r.put("task.json", all);
  expect(await r.get("status.json", 256)).toEqual(all);
  expect(await r.get("status.json", 255)).toBeNull();
  expect(await r.get("report.txt", 256)).toBeNull();
  await expectBroke(r.jobDone(), "worker-down");
});

describe("waitForWorker", () => {
  test("it tries again until the worker answers", async () => {
    const ends = [ended(255), ended(null, "", "", "timeout"), ended(0, `no${LF}`)], { r, calls } = remote(() => ends.shift()!);
    await r.waitForWorker(60_000);
    expect(calls).toHaveLength(3);
  });
  test("a worker that never answers is given up in time, and no try outlasts the wait", async () => {
    const { r, calls } = remote(() => ended(255)), before = performance.now();
    await expectBroke(r.waitForWorker(1500), "worker-down");
    expect(performance.now() - before).toBeLessThan(10_000);
    expect(calls.length).toBeGreaterThan(1);
    for (const { options } of calls) expect(options.timeoutMs).toBeLessThanOrEqual(1500);
  });
  // A snapshot that holds a finished job would hand its result to this run.
  test("a worker that says a job is done before any was started is not reset", async () => {
    const { r, calls } = remote(() => ended(0, `yes${LF}`));
    await expectBroke(r.waitForWorker(60_000), "reset-failed");
    expect(calls).toHaveLength(1);
  });
  test("one try gets no more than 15 seconds of a long wait", async () => {
    const { r, calls } = remote(() => ended(0, `no${LF}`));
    await r.waitForWorker(180_000);
    expect(calls[0]!.options.timeoutMs).toBe(15_000);
  });
});
