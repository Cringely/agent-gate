// The two images' files, read and run without changing the machine. job.test.ts runs a whole job.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { posixBash } from "../../../test/posix-sh";
import { isDevice } from "../broker/probe";
import { filesHash, filesOf } from "../files";
import { parseJobStatus } from "../verdict";

// Most tests start a shell, which can take many seconds on a busy Windows machine.
setDefaultTimeout(60_000);

const read = (name: string) => readFileSync(join(import.meta.dir, name), "utf8");
const lines = (name: string) => read(name).split("\n").filter((l) => l !== "");
const bash = (...args: string[]) => {
  const run = Bun.spawnSync([posixBash(), ...args], { cwd: import.meta.dir, stdin: "ignore" });
  return { code: run.exitCode, out: run.stdout.toString(), err: run.stderr.toString() };
};

const scripts = readdirSync(import.meta.dir).filter((f) => read(f).startsWith("#!"));
test("the scripts are found by their first line", () => {
  expect(scripts).toContain("sbx");
  expect(scripts).toContain("worker-setup.sh");
  expect(scripts).toContain("gateway-setup.sh");
});
test.each(scripts)("bash can parse %s", (name) => expect(bash("-n", name)).toEqual({ code: 0, out: "", err: "" }));

test.each([
  [["put", "../x"]],
  [["put", ""]],
  [["put", "status.json"]],
  [["get", "/etc/passwd"]],
  [["get", "base.tar"]],
  [["get"]],
  [["start;", "id"]],
  [["start", "id"]],
  [[]],
])("sbx refuses %p", (args) => expect(bash("sbx", ...args)).toEqual({ code: 2, out: "", err: "unknown\n" }));

// Without the rest of the worker, on files that a test puts where a job leaves them.
test.each<[string, (seed: string) => string, (sent: string, whole: string) => void]>([
  ["a short one whole", () => "one line", (sent, whole) => expect(sent).toBe(whole)], ["an empty one", () => "", (sent) => expect(sent).toBe("")],
  ["one of 32 MB whole", (seed) => seed.repeat(3_200_000), (sent, whole) => expect(sent === whole).toBe(true)],
  ["both ends of a longer one, and one byte more than the limit, which tells it apart", (seed) => `START${seed.repeat(4_000_000)}END`, (sent, whole) => expect(sent === whole.slice(0, 16_000_000) + whole.slice(-16_000_001)).toBe(true)],
])("sbx sends %s of the agent's two records", (_name, content, check) => {
  const dir = mkdtempSync(join(tmpdir(), "records-")).replaceAll("\\", "/"), whole = content("0123456789");
  folders.push(dir);
  mkdirSync(join(dir, "out"));
  writeFileSync(join(dir, "sbx"), read("sbx").replace("run=/srv/run ", `run='${dir}' `));
  for (const name of ["stream.jsonl", "agent.err"]) {
    expect(bash(join(dir, "sbx").replaceAll("\\", "/"), "get", name)).toMatchObject({ code: 1, out: "" });
    writeFileSync(join(dir, "out", name), whole);
    const { code, out } = bash(join(dir, "sbx").replaceAll("\\", "/"), "get", name);
    expect(code).toBe(0); check(out, whole);
  }
});

// The part of sbx that stands between the agent and its record, with a stand-in for systemctl and an agent that writes and then says so.
test.each<[string, string, { out: string; ends: string; killed: string }]>([
  ["a stream under the limit is left alone", "printf 12345", { out: "12345", ends: "0 0", killed: "" }], ["one just at the limit too", "printf 1234567890", { out: "1234567890", ends: "0 0", killed: "" }],
  ["one byte more ends the agent, whatever it says at its end", "printf 12345678901", { out: "1234567890", ends: "0 1", killed: "kill --signal=KILL sandbox-agent.service" }],
  ["the end of an agent that fails is its own", "(printf 123; exit 7)", { out: "123", ends: "7 0", killed: "" }],
])("%s", (_name, agent, { out, ends, killed }) => {
  const dir = mkdtempSync(join(tmpdir(), "stream-")).replaceAll("\\", "/");
  folders.push(dir);
  const run = bash("-c", `eval "$(sed '/^case /,$d' sbx)"; systemctl() { echo "$*" >> '${dir}/killed'; }; ends=(0 0); ${agent} | keep_stream 10 > '${dir}/out' || ends=("\${PIPESTATUS[@]}"); echo "\${ends[*]}"`);
  expect(run).toEqual({ code: 0, out: `${ends}\n`, err: "" });
  expect(readFileSync(join(dir, "out"), "utf8")).toBe(out); expect(existsSync(join(dir, "killed")) ? readFileSync(join(dir, "killed"), "utf8").trim() : "").toBe(killed);
});
test("a stream that head cannot keep is reported, and systemctl is asked to end the agent", () => {
  const run = bash("-c", `eval "$(sed '/^case /,$d' sbx)"; systemctl() { echo ended >&2; }; head() { return 1; }; printf 123 | keep_stream 10 || echo no`);
  expect(run).toEqual({ code: 0, out: "no\n", err: "ended\n" });
});

test("a record that grew past the limit after it was measured is told apart", () => {
  const dir = mkdtempSync(join(tmpdir(), "grown-")).replaceAll("\\", "/");
  folders.push(dir);
  mkdirSync(join(dir, "out")); writeFileSync(join(dir, "out", "stream.jsonl"), "x".repeat(33_000_000)); writeFileSync(join(dir, "sbx"), read("sbx").replace("run=/srv/run ", `run='${dir}' `));
  expect(bash("-c", `stat() { echo 5; }; set -- get stream.jsonl; . '${dir}/sbx'`).out.length).toBe(32_000_001);
});

// A whole job on a disk that the agent fills up. It needs root for the mount, so CI asks sudo for it. The paths are moved into the mount.
// systemd, the two users and the installer are stand-ins. The disk, git, jq and every line of the job are real.
const root = process.platform !== "linux" || Bun.which("jq") === null ? null : process.getuid?.() === 0 ? [] : process.env.GITHUB_ACTIONS === "true" ? ["sudo", "-n"] : null;
test.skipIf(root === null)("a job that fills the disk still says that it is done, with a status that nobody can take for a good one", () => {
  const dir = mkdtempSync(join(tmpdir(), "full-")), at = join(dir, "disk"), asRoot = (script: string) => Bun.spawnSync([...root!, "bash", "-c", script], { cwd: import.meta.dir, stdin: "ignore" });
  mkdirSync(at);
  const moved = [["/srv/run", `${at}/run`], ["/work", `${at}/work`], ["/srv/check", `${at}/check`], ["/dev/shm", `${at}/shm`], ["/opt/sandbox", `${at}/opt`], ["/usr/local/bin/claude", `${at}/claude`], [" -o agent -g agent", ""], [" -o check -g check", ""]] as const;
  // The lines before the words that sbx takes. No name of the machine's own folders may be left in them.
  const lines = moved.reduce((text, [from, to]) => text.replaceAll(from, to), read("sbx").slice(0, read("sbx").indexOf('case "${1:-}')));
  writeFileSync(join(dir, "job.sh"), `${lines}
as() { local folder=$3; shift 3; (cd "$folder" && HOME=$run "$@"); }
chown() { :; }
systemctl() { :; }
pwsh() { :; }
mkdir -p "$run/in" "${at}/shm" "${at}/opt" "${at}/tree/test"
touch "${at}/opt/preamble.txt" "${at}/opt/claude.args"
echo true > "${at}/tree/test/check.sh"
tar -C "${at}/tree" -cf "$run/in/base.tar" .
echo '{"prompt":"x","check":{"command":["sh","test/check.sh"],"files":["test/check.sh"]},"model":"m","effort":"high","maxTurns":1,"checkSeconds":9,"agentSeconds":9}' > "$task"
printf '#!/bin/sh\nhead -c "$FILL" /dev/zero\n' > "${at}/claude"; chmod 755 "${at}/claude"
job
`);
  const run = (fill: number) => {
    const end = asRoot(`mount -t tmpfs -o size=4m none '${at}' && { FILL=${fill} bash '${join(dir, "job.sh")}' > /dev/null 2>&1; echo "job $?"; [ -f '${at}/run/out/done' ] && echo done; cat '${at}/run/out/status.json'; umount '${at}'; }`);
    return end.stdout.toString();
  };
  try {
    // The same job with room is a whole one, so the stand-ins do not decide this.
    const [code, done, ...status] = run(10).split("\n");
    expect([code, done]).toEqual(["job 0", "done"]); expect(JSON.parse(status.join(""))).toMatchObject({ stage: "done", streamFull: false, check: 0 });
    const full = run(20_000_000).split("\n");
    expect(full[0]).not.toBe("job 0"); expect(full[1]).toBe("done"); expect(parseJobStatus(new TextEncoder().encode(full.slice(2).join("\n")))).toBeNull();
  } finally { asRoot(`umount '${at}' 2> /dev/null; rm -rf '${dir}'`); }
});

test("claude.env holds each name once, and a dummy", () => {
  const names = lines("claude.env").map((l) => l.split("=")[0]!);
  expect(names.filter((n, i) => names.indexOf(n) !== i)).toEqual([]);
  expect(lines("claude.env")).toContain("ANTHROPIC_AUTH_TOKEN=sandbox-dummy");
});
test("claude.args answers every permission question with none", () => {
  const args = lines("claude.args");
  expect(args[args.indexOf("--permission-prompts") + 1]).toBe("none");
});
test("the preamble ends right before the task", () => expect(read("preamble.txt")).toEndWith("\nThe task:\n"));

// The build scripts run from a copy that lacks its inputs, so they stop before they touch the machine, even as root.
const HASHES = lines("pins.env").map((l) => l.match(/^([A-Z]+_SHA256)=/)?.[1]).filter((n) => n !== undefined);
const folders: string[] = [];
afterEach(() => { for (const f of folders.splice(0)) rmSync(f, { recursive: true, force: true }); });
function copy(change: (pins: string) => string = (p) => p, inputs: Record<string, string> = {}, script = "worker-setup.sh") {
  const root = mkdtempSync(join(tmpdir(), "setup-"));
  folders.push(root);
  const dir = join(root, "image");
  cpSync(import.meta.dir, dir, { recursive: true });
  writeFileSync(join(dir, "pins.env"), change(read("pins.env")));
  mkdirSync(join(root, "broker"));
  for (const [name, text] of Object.entries(inputs)) writeFileSync(join(dir, name), text);
  return join(dir, script).replaceAll("\\", "/");
}
const HARNESS = new Bun.CryptoHasher("sha256").update("x").digest("hex");
const NET = `GATEWAY_SBX_IP=192.0.2.1\nBROKER_PORT=8080\nWORKER_IP=192.0.2.2\nSBX_PREFIX=24\nHARNESS_SHA256=${HARNESS}\n`;

test("pins.env holds a hash for each download", () => {
  expect(HASHES).toEqual(["UBUNTU_SHA256", "BUN_SHA256", "CLAUDE_SHA256", "PWSH_SHA256", "PESTER_SHA256"]);
});
test("with good pins the build goes on to ask for its inputs", () => {
  expect(bash(copy(), "api-key")).toEqual({ code: 1, out: "", err: "STOP worker.env is missing\n" });
});
test.each(HASHES.flatMap((name) => [
  [name, "one character short", (p: string) => p.replace(new RegExp(`(${name}=)[0-9a-f]`), "$1")],
  [name, "not hex", (p: string) => p.replace(new RegExp(`(${name}=)[0-9a-f]`), "$1g")],
  [name, "gone", (p: string) => p.replace(new RegExp(`${name}=.*`), "")],
] as const))("the build stops when %s is %s", (name, _what, change) => {
  expect(bash(copy(change), "api-key")).toEqual({ code: 1, out: "", err: `STOP ${name} in pins.env is not 64 hex characters\n` });
});
test.each([[[]], [["max"]], [["api-key", "more"]]])("the build refuses the arguments %p", (args) => {
  const run = bash(copy(), ...args);
  expect(run.code).toBe(2);
  expect(run.err).toStartWith("usage:");
});
test.each([
  ["a name that would carry the home network into the image", `${NET}ROUTER=192.0.2.9\n`, "worker.env may not hold ROUTER"],
  ["a value that is no address", NET.replace("192.0.2.1", "$(id)"), "GATEWAY_SBX_IP in worker.env is not valid"],
  ["a port that is no number", NET.replace("8080", "80a"), "BROKER_PORT in worker.env is not valid"],
  ["a missing name", NET.replace(/WORKER_IP=.*\n/, ""), "WORKER_IP in worker.env is not valid"],
  ["a whole network where a prefix length belongs", NET.replace("PREFIX=24", "PREFIX=192.0.2.0/24"), "SBX_PREFIX in worker.env is not valid"],
  ["an address that cannot be", NET.replace("192.0.2.2", "192.0.2.256"), "WORKER_IP in worker.env is not valid"],
  ["a hash that is cut short", NET.replace(HARNESS, HARNESS.slice(1)), "HARNESS_SHA256 in worker.env is not valid"],
  ["no hash for harness.tar", NET.replace(/HARNESS_SHA256=.*\n/, ""), "HARNESS_SHA256 in worker.env is not valid"],
  ["a port that the broker may not listen on", NET.replace("8080", "1023"), "BROKER_PORT in worker.env is under 1024, where the broker may not listen"],
  ["a port that cannot be", NET.replace("8080", "65536"), "BROKER_PORT in worker.env is not valid"],
])("the build refuses worker.env with %s", (_what, env, said) => {
  expect(bash(copy(undefined, { "worker.env": env }), "api-key")).toEqual({ code: 1, out: "", err: `STOP ${said}\n` });
});
test("a good worker.env is taken, with Windows line ends too", () => {
  for (const env of [NET, NET.replaceAll("\n", "\r\n")])
    expect(bash(copy(undefined, { "worker.env": env }), "api-key").err).toBe("STOP runner.pub is missing\n");
});

// Public keys that belong to nobody: 32 equal bytes in the form ssh-keygen reads.
const field = (b: Buffer) => Buffer.concat([Buffer.from([0, 0, 0, b.length]), b]);
const key = (fill: number) => `ssh-ed25519 ${Buffer.concat([field(Buffer.from("ssh-ed25519")), field(Buffer.alloc(32, fill))]).toString("base64")}`;
const KEY = `${key(0)}\n`;
// Runs main as the given user. It cannot get past the look at the processor, so nothing is built even as root.
function mainAs(uid: number, key: string, harness = "x") {
  const script = copy(undefined, { "worker.env": NET, "runner.pub": key, "harness.tar": harness });
  writeFileSync(join(script, "../../broker/probe.ts"), "x");
  return bash("-c", `. '${script}'; id() { echo ${uid}; }; check_cpu() { stop "at the processor"; }; main api-key`).err;
}
test("the build goes on as root with one public key", () => expect(mainAs(0, KEY)).toBe("STOP at the processor\n"));
test("the build refuses another harness.tar than the one worker.env names", () => expect(mainAs(0, KEY, "y")).toBe("STOP harness.tar is not the file that worker.env names\n"));
test("the build refuses to run without root", () => expect(mainAs(1000, KEY)).toBe("STOP this needs root\n"));
const MORE = "has more in it than the key. Take that away on the workstation, destroy this machine and build it anew, because the text can stay on its disk";
test.each([[" me@example.invalid"], ["\tme"], [" me@example.invalid\r"]])("the build refuses a runner.pub with the comment %j, which can name a person or a machine", (comment) => {
  expect(mainAs(0, `${key(0)}${comment}\n`)).toBe(`STOP runner.pub ${MORE}\n`);
});
test.each([["two keys", KEY + KEY], ["two keys and no last line end", KEY + KEY.trimEnd()], ["something else", "no key\n"]])("the build refuses a runner.pub with %s", (_what, key) => {
  expect(mainAs(0, key)).toEndWith("STOP runner.pub is not one public key\n");
});

// Runs main with a stand-in for each step, so what is seen is which steps the build takes, with what and in which order.
const steps = (...names: string[]) => names.map((n) => `${n}() { echo "${n} $*"; }`).join("; ");
test("the worker's build takes every step, with the pinned git, and locks SSH before it cleans up", () => {
  const script = copy(undefined, { "worker.env": NET, "runner.pub": KEY, "harness.tar": "x" });
  writeFileSync(join(script, "../../broker/probe.ts"), "x");
  const run = bash("-c", `. '${script}'; id() { echo 0; }; check_cpu() { :; }; ${steps("install_packages", "install_tools", "add_users", "install_job", "write_settings", "install_payload", "lock_ssh", "clean_up", "shutdown")}
    set_network() { echo "set_network $(grep -c 'addresses: \\[192.0.2.2/24\\]')"; }; main api-key`);
  const git = read("pins.env").match(/^GIT_VERSION=(.*)$/m)![1]!.trim();
  expect(run.err).toBe("");
  expect(run.out.split("\n").map((l) => l.trim())).toEqual([`install_packages git=${git} jq curl unzip ca-certificates gnupg libicu74`, "install_tools", "add_users", "install_job", "write_settings", "install_payload",
    "lock_ssh /etc/ssh/sshd_config.d/00-sandbox.conf /root/.ssh /run/sshd", "set_network 1", "clean_up", "OK the worker is built and shuts down now", "shutdown -h now", ""]);
});
// The files that somebody put beside the script. The snapshot would hold them for every run.
test("the clean-up takes away what was put beside the script, and nothing of the repository", () => {
  const inputs = ["worker.env", "gateway.env", "admin.pub", "runner.pub", "harness.tar"], script = copy(undefined, Object.fromEntries(inputs.map((name) => [name, "x"])));
  const ours = readdirSync(import.meta.dir).sort(), left = () => readdirSync(join(script, "..")).sort();
  expect(left()).toEqual([...ours, ...inputs].sort());
  expect(bash("-c", `. '${script}'; forget_inputs`)).toEqual({ code: 0, out: "", err: "" }); expect(left()).toEqual(ours);
  // Stand-ins for all that touches the machine itself.
  expect(bash("-c", `. '${script}'; opt='${script}.gone'; mkdir "$opt"; ${steps("touch", "rm", "journalctl", "find", "forget_inputs")}; dpkg() { :; }; clean_up`).out).toContain("forget_inputs");
});
test("packages come only from lists with a good signature, and what is not needed goes", () => {
  const install = (update: string, installed: string) => call(`apt-get() { echo "apt-get $*"; [ "$1" != update ] || ${update}; }; dpkg-query() { printf '${installed}'; }; install_packages one two`);
  const taken = ["apt-get update -q -o APT::Update::Error-Mode=any", "apt-get install -y -q --no-install-recommends one two"];
  expect(install("true", "snapd installed\\nqemu-guest-agent not-installed\\n").out.trim().split("\n")).toEqual([...taken, "apt-get purge -y -q snapd", "apt-get clean"]);
  expect(install("true", "").out.trim().split("\n")).toEqual([...taken, "apt-get clean"]);
  expect(install("false", "")).toMatchObject({ code: 1, out: `${taken[0]}\n` });
});
test("the job's files are put in place, and a probe that does not work stops the build", () => {
  const dir = mkdtempSync(join(tmpdir(), "job-")).replaceAll("\\", "/");
  folders.push(dir);
  const job = (setup = "") => call(`opt='${dir}/sandbox' GATEWAY_SBX_IP=192.0.2.1 BROKER_PORT=8080; ${setup} install_job; echo done`);
  expect(job()).toEqual({ code: 0, out: "done\n", err: "" });
  expect(readdirSync(`${dir}/sandbox`).sort()).toEqual(["claude.args", "files.sha256", "preamble.txt", "probe.target", "probe.ts", "sbx"]);
  expect(readFileSync(`${dir}/sandbox/probe.target`, "utf8")).toBe("192.0.2.1 8080\n");
  expect(readFileSync(`${dir}/sandbox/files.sha256`, "utf8")).toBe(`${filesHash("worker")}\n`);
  expect(job("bun() { echo answered; };")).toEqual({ code: 1, out: "", err: "STOP probe.ts does not work\n" });
});

// sbx with the machine's own folders moved, and a stand-in for bun or curl.
function askSbx(words: string, setup: string) {
  const dir = mkdtempSync(join(tmpdir(), "sbx-")).replaceAll("\\", "/");
  folders.push(dir);
  writeFileSync(join(dir, "probe.target"), "127.0.0.1 1\n"); writeFileSync(join(dir, "sbx"), read("sbx").replaceAll("/opt/sandbox/", `${dir}/`).replace("exec /usr/local/bin/bun", "bun"));
  return bash("-c", `${setup}; set -- ${words}; . '${dir}/sbx'`);
}
test("a probe calls the broker from a source port that the worker's firewall file does not let out", () => {
  const { out } = askSbx("probe", `curl() { echo "$*" >&2; printf '0.000000'; return 28; }`), { err } = askSbx("probe", `curl() { echo "$*" >&2; return 28; }`);
  expect(out).toBe("blocked\n"); expect(err).toContain("--local-port 1023 http://127.0.0.1:1/");
  const [, from] = readFileSync(join(sandbox, "host/worker.fw.tmpl"), "utf8").match(/^OUT ACCEPT .* -sport ([0-9]+):65535$/m)!;
  expect(Number(from)).toBeGreaterThan(1023);
  expect(askSbx("probe broker", `bun() { echo "$*"; }`).out).toEndWith("/probe.ts 127.0.0.1 1\n");
  expect(askSbx("probe other", "true")).toEqual({ code: 2, out: "", err: "unknown\n" });
});
// curl's exit code alone does not say it: 28 stands also for a connection that was made and then gave no answer in time.
test.each([
  ["no connection before the limit", "0.000000", 28, "blocked"], ["a connection that is refused", "0.000000", 7, "refused"], ["an answer", "0.000412", 0, "answered"],
  ["a connection without an answer", "0.000412", 28, "answered"], ["a connection that is cut", "0.000412", 56, "answered"],
  ["a source port that is taken", "0.000000", 45, null], ["no curl", "", 127, null], ["a curl that says nothing", "", 0, null],
])("a probe with %s", (_what, connected, exit, word) => {
  const run = askSbx("probe", `curl() { printf '${connected}'; return ${exit}; }`);
  if (word === null) { expect(run.code).not.toBe(0); expect(run.out).toBe(""); } else expect(run).toEqual({ code: 0, out: `${word}\n`, err: "" });
});

// The functions of worker-setup.sh, called the way the script calls them. CI has jq. Git Bash does not.
const call = (command: string) => bash("-c", `. ./worker-setup.sh; ${command}`);
test.each([
  ["passes on Intel's virtualization", "fpu vmx avx2", "STOP this machine could run virtual machines of its own\n"],
  ["passes on AMD's virtualization", "fpu svm avx2", "STOP this machine could run virtual machines of its own\n"],
  ["lacks AVX2", "fpu avx", "STOP the processor type has no AVX2\n"],
  ["is right", "fpu avx avx2", ""],
])("the build looks at a processor that %s", (_what, flags, said) => {
  const dir = mkdtempSync(join(tmpdir(), "cpu-"));
  folders.push(dir);
  const file = join(dir, "cpuinfo").replaceAll("\\", "/");
  writeFileSync(file, `processor\t: 0\nflags\t\t: ${flags}\n`);
  expect(call(`check_cpu '${file}'`)).toEqual({ code: said === "" ? 0 : 1, out: "", err: said });
});
// CLAUDE_CODE_OAUTH_TOKEN would make the client send the OAuth beta, which the broker refuses from the worker.
test.skipIf(Bun.which("jq") === null)("managed settings carry claude.env, the broker's address and the dummy in ANTHROPIC_AUTH_TOKEN, whatever the credential kind", () => {
  const shared = Object.fromEntries(lines("claude.env").map((l) => l.split(/=(.*)/s).slice(0, 2)));
  const run = call("managed_settings http://192.0.2.1:8080");
  expect(run.err).toBe("");
  expect(JSON.parse(run.out)).toEqual({
    env: { ...shared, ANTHROPIC_AUTH_TOKEN: "sandbox-dummy", ANTHROPIC_BASE_URL: "http://192.0.2.1:8080" },
    allowedProviders: ["customEndpoint"],
    skipWebFetchPreflight: true,
  });
});
// One list for each machine, which the build and the runner both read. What is on no list can change unnoticed.
const MACHINES = ["gateway", "worker"] as const;
const sandbox = join(import.meta.dir, "..");
const shipped = (dir: string) => readdirSync(join(sandbox, dir)).filter((f) => !f.endsWith(".test.ts") && !f.endsWith(".files")).map((f) => `${dir}/${f}`);
test("every file of the images and the broker is on a list, and the gateway's holds the whole broker", () => {
  const [gateway, worker] = MACHINES.map((machine) => filesOf(machine));
  expect(shipped("image").filter((f) => !gateway!.includes(f) && !worker!.includes(f))).toEqual([]);
  expect(shipped("broker").filter((f) => !gateway!.includes(f))).toEqual([]);
});
test.each(MACHINES)("the %s's list holds each file of the repository that its build asks for", (machine) => {
  const asked = read(`${machine}-setup.sh`).match(/^  need_files ([a-z].*)$/m)![1]!.split(" ").map((f) => (f.startsWith("../") ? f.slice(3) : `image/${f}`));
  const ours = asked.filter((f) => existsSync(join(sandbox, f)));
  expect(ours.length).toBeGreaterThan(3);
  expect(filesOf(machine)).toEqual(expect.arrayContaining([...ours, `image/${machine}-setup.sh`, "image/worker-setup.sh", "image/pins.env"]));
});
// A copy of what the two lists name, so that a test can change it.
function sandboxCopy(change: (text: string, name: string) => string): string {
  const dir = mkdtempSync(join(tmpdir(), "files-"));
  folders.push(dir);
  for (const name of new Set(MACHINES.flatMap((machine) => [`image/${machine}.files`, ...filesOf(machine)]))) {
    mkdirSync(join(dir, name, ".."), { recursive: true });
    writeFileSync(join(dir, name), change(readFileSync(join(sandbox, name), "utf8"), name));
  }
  return dir;
}
const builtHash = (machine: string, dir = sandbox) => call(`here='${dir.replaceAll("\\", "/")}/image'; files_hash ${machine}`);
test.each(MACHINES)("the %s's build and the runner get the same hash, whatever the line ends", (machine) => {
  const hash = filesHash(machine);
  expect(hash).toMatch(/^[0-9a-f]{64}$/);
  expect(builtHash(machine)).toEqual({ code: 0, out: `${hash}\n`, err: "" });
  const windows = sandboxCopy((text) => text.replaceAll("\n", "\r\n"));
  expect(filesHash(machine, windows)).toBe(hash);
  expect(builtHash(machine, windows).out).toBe(`${hash}\n`);
});
test.each(MACHINES)("an empty line on the list of the %s changes neither hash", (machine) => {
  const list = `image/${machine}.files`;
  expect(filesOf(machine)).not.toContain(list);
  const spaced = sandboxCopy((text, name) => (name === list ? `\n${text.replaceAll("\n", "\n\r\n")}\n` : text));
  expect(filesHash(machine, spaced)).toBe(filesHash(machine));
  expect(builtHash(machine, spaced)).toEqual({ code: 0, out: `${filesHash(machine)}\n`, err: "" });
});
test.each(MACHINES)("a change to any one file of the %s changes its hash", (machine) => {
  const seen = filesOf(machine).map((changed) => filesHash(machine, sandboxCopy((text, name) => (name === changed ? `${text}#` : text))));
  expect(new Set([filesHash(machine), ...seen]).size).toBe(filesOf(machine).length + 1);
  const copy = sandboxCopy((text, name) => (name === filesOf(machine)[0] ? `${text}#` : text));
  expect(builtHash(machine, copy).out).toBe(`${seen[0]}\n`);
});
test.each(MACHINES)("the build of the %s stops when a file on its list is missing", (machine) => {
  const copy = sandboxCopy((text) => text), name = filesOf(machine)[1]!;
  rmSync(join(copy, name));
  expect(builtHash(machine, copy)).toEqual({ code: 1, out: "", err: `STOP ../${name} is missing\n` });
  expect(() => filesHash(machine, copy)).toThrow();
});
test.skipIf(Bun.which("jq") === null)("the payload is quieted and otherwise kept", () => {
  const dir = mkdtempSync(join(tmpdir(), "settings-"));
  folders.push(dir);
  const file = join(dir, "settings.json");
  writeFileSync(file, JSON.stringify({ enabledPlugins: { a: true, b: false }, extraKnownMarketplaces: { m: {} }, statusLine: {}, outputStyle: "Other", hooks: { Stop: [] } }));
  const run = call(`quiet_settings < '${file}'`);
  expect(run.err).toBe("");
  expect(JSON.parse(run.out)).toEqual({ enabledPlugins: { a: false, b: false }, outputStyle: "default", hooks: { Stop: [] } });
});
test("the final network has one address and no way out, whatever the card is called during the build", () => {
  const net = Bun.YAML.parse(call("WORKER_IP=192.0.2.2 SBX_PREFIX=24; network_file").out);
  expect(net).toEqual({ network: { version: 2, ethernets: { sandbox: {
    match: { name: "en*" }, dhcp4: false, dhcp6: false, "accept-ra": false, "link-local": [], addresses: ["192.0.2.2/24"] } } } });
});
test.each([["the pinned file", "pinned", 0, ""], ["anything else", "changed", 1, "STOP https://example.invalid/x is not the pinned file\n"]])("a download that is %s", (_what, text, code, said) => {
  const dir = mkdtempSync(join(tmpdir(), "fetch-"));
  folders.push(dir);
  const file = join(dir, "x").replaceAll("\\", "/");
  const hash = new Bun.CryptoHasher("sha256").update("pinned").digest("hex");
  const run = call(`curl() { printf ${text} > '${file}'; }; fetch https://example.invalid/x ${hash} '${file}'; echo used`);
  expect(run.code).toBe(code);
  expect(run.out.endsWith("used\n")).toBe(code === 0);
  expect(run.err).toEndWith(said);
});
test("every address in the build goes through fetch", () => {
  const addressed = read("worker-setup.sh").split("\n").filter((l) => l.includes("https://"));
  expect(addressed.length).toBeGreaterThan(3);
  for (const line of addressed) expect(line).toStartWith("  fetch \"https://");
});
test("no address, key or credential is written in these files", () => {
  for (const f of readdirSync(import.meta.dir).filter((f) => !f.endsWith(".test.ts"))) {
    expect(read(f)).not.toMatch(/\b(10|172|192)\.\d+\.\d+\.\d+\b|ssh-ed25519 AAAA/);
  }
});

// The gateway. Its build ran as a whole in a virtual machine only. These are the parts that can run anywhere.
const GATE = "GATEWAY_HOME_IP=192.0.2.10\nHOME_PREFIX=24\nROUTER=192.0.2.9\nRESOLVER=192.0.2.3\nWORKSTATION=192.0.2.20\n"
  + "GATEWAY_SBX_IP=198.51.100.1\nSBX_PREFIX=28\nWORKER_IP=198.51.100.2\nBROKER_PORT=8787\nPROBE_HOST=192.0.2.9\nPROBE_PORT=443\n";
const ADMIN = `${key(1)}\n`, RUNNER = `${key(2)}\n`;
const gateway = (inputs: Record<string, string>, change?: (pins: string) => string) => copy(change, inputs, "gateway-setup.sh");
const buildGateway = (env: string) => bash(gateway({ "gateway.env": env }), "api-key");
// A function of gateway-setup.sh, called with the values of a good gateway.env.
const gate = (command: string) =>
  bash("-c", `. '${gateway({ "gateway.env": GATE, "admin.pub": ADMIN, "runner.pub": RUNNER })}'; read_env gateway.env "\${gateway_names[@]}"; ${command}`);

test.each([[[]], [["max"]], [["api-key", "more"]]])("the gateway build refuses the arguments %p", (args) => {
  const run = bash(gateway({}), ...args);
  expect(run.code).toBe(2);
  expect(run.err).toStartWith("usage: gateway-setup.sh");
});
test("the gateway build stops at a broken pin and at a missing gateway.env", () => {
  expect(bash(gateway({}, (p) => p.replace(/BUN_SHA256=.*/, "")), "api-key").err).toBe("STOP BUN_SHA256 in pins.env is not 64 hex characters\n");
  expect(bash(gateway({}), "api-key")).toEqual({ code: 1, out: "", err: "STOP gateway.env is missing\n" });
});
test.each([
  ["a name nobody reads", `${GATE}STORAGE=x\n`, "gateway.env may not hold STORAGE"],
  ["a pattern where the workstation's address belongs", GATE.replace("192.0.2.20", "192.0.2.*"), "WORKSTATION in gateway.env is not valid"],
  ["two workstations", GATE.replace("192.0.2.20", "192.0.2.20 root@192.0.2.21"), "WORKSTATION in gateway.env is not valid"],
  ["a home prefix over 32", GATE.replace("HOME_PREFIX=24", "HOME_PREFIX=33"), "HOME_PREFIX in gateway.env is not valid"],
  ["a port that the broker may not listen on", GATE.replace("8787", "443"), "BROKER_PORT in gateway.env is under 1024, where the broker may not listen"],
  // The gateway would call it through its sandbox card, and nobody there answers.
  ...([["28", "192.0.2.1"], ["30", "192.0.2.8"]] as const).map(([prefix, address]): [string, string, string] =>
    [`a probe host inside the sandbox network ${address}/${prefix}`, GATE.replace("GATEWAY_SBX_IP=198.51.100.1\nSBX_PREFIX=28", `GATEWAY_SBX_IP=${address}\nSBX_PREFIX=${prefix}`), "PROBE_HOST in gateway.env lies in the sandbox network"]),
  ["port 0", GATE.replace("8787", "0"), "BROKER_PORT in gateway.env is not valid"],
  ["a probe host that would end the JSON string", GATE.replace("PROBE_HOST=192.0.2.9", "PROBE_HOST=x\",\"port\":1"), "PROBE_HOST in gateway.env is not valid"],
  ...["router.example", "localhost", "0.0.0.0", "127.0.0.1", "224.0.0.1", "255.255.255.255", "192.0.2", "192.0.2.256", "192.0.2.09", "2001:db8::9"].map((host): [string, string, string] =>
    [`${host} as the probe host`, GATE.replace("PROBE_HOST=192.0.2.9", `PROBE_HOST=${host}`), "PROBE_HOST in gateway.env is not valid"]),
  ...([["another network", "198.51.100.9", 24], ["the address just past the network", "192.0.3.1", 24], ["the address just past a smaller network", "192.0.2.17", 28], ["the network's own address", "192.0.2.0", 24],
    ["everybody in the network", "192.0.2.255", 24], ["everybody in a smaller network", "192.0.2.15", 28], ["the gateway itself", "192.0.2.10", 24], ["the workstation", "192.0.2.20", 24], ["a network without room for one", "192.0.2.11", 31], ["a network of one address", "192.0.2.10", 32],
  ] as const).map(([what, host, prefix]): [string, string, string] =>
    [`a probe host that is ${what}`, GATE.replace("PROBE_HOST=192.0.2.9", `PROBE_HOST=${host}`).replace("HOME_PREFIX=24", `HOME_PREFIX=${prefix}`), "PROBE_HOST in gateway.env is not another device in the home network"]),
  ["a missing name", GATE.replace(/RESOLVER=.*\n/, ""), "RESOLVER in gateway.env is not valid"],
])("the gateway build refuses gateway.env with %s", (_what, env, said) => {
  expect(buildGateway(env)).toEqual({ code: 1, out: "", err: `STOP ${said}\n` });
});
test("the build takes the same first numbers for a probe host as the runner does", () => {
  const firsts = Array.from({ length: 256 }, (_, i) => i), taken = firsts.filter((i) => isDevice(`${i}.0.2.9`));
  const run = gate(`for i in ${firsts.join(" ")}; do printf 'PROBE_HOST=%s.0.2.9' $i > "$here/one.env"; (read_env one.env PROBE_HOST) 2> /dev/null && echo $i || true; done`);
  expect(run).toEqual({ code: 0, out: taken.map((i) => `${i}\n`).join(""), err: "" });
});
test.each([["192.0.2.9", 24], ["192.0.2.1", 24], ["192.0.2.254", 24], ["192.0.2.14", 28], ["192.0.200.0", 16]])("a good gateway.env is taken, with %s to probe and the prefix %d", (host, prefix) =>
  expect(buildGateway(GATE.replace("PROBE_HOST=192.0.2.9", `PROBE_HOST=${host}`).replace("HOME_PREFIX=24", `HOME_PREFIX=${prefix}`)).err).toBe("STOP admin.pub is missing\n"));

// Runs main as the given user, and stops it at the first step that would change the machine.
function gatewayAs(uid: number, admin: string, runner: string) {
  const script = gateway({ "gateway.env": GATE, "admin.pub": admin, "runner.pub": runner });
  for (const file of ["broker/main.ts", "broker/gatectl.ts", "json.ts"]) writeFileSync(join(script, "../..", file), "x");
  return bash("-c", `. '${script}'; id() { echo ${uid}; }; install_packages() { stop "at the packages"; }; main subscription`).err;
}
test("the gateway build goes on as root with two keys", () => expect(gatewayAs(0, ADMIN, RUNNER)).toBe("STOP at the packages\n"));
test("the gateway build refuses to run without root", () => expect(gatewayAs(1000, ADMIN, RUNNER)).toBe("STOP this needs root\n"));
test("the gateway's build takes every step, and the build's own root key goes once the new login has worked", () => {
  const script = gateway({ "gateway.env": GATE, "admin.pub": ADMIN, "runner.pub": RUNNER });
  for (const file of ["broker/main.ts", "broker/gatectl.ts", "json.ts"]) writeFileSync(join(script, "../..", file), "x");
  const run = bash("-c", `. '${script}'; id() { echo 0; }; ${steps("install_packages", "add_gateway_users", "install_broker", "set_kernel", "switch_ssh", "rm", "clean_up", "shutdown")}
    set_network() { echo "set_network $(grep -c addresses)"; }; main subscription`);
  expect(run.err).toBe("");
  expect(run.out.split("\n").map((l) => l.trim())).toEqual(["install_packages curl unzip ca-certificates", "add_gateway_users", "install_broker subscription", "set_kernel /etc/sysctl.d/99-sandbox.conf", "set_network 3",
    "switch_ssh /etc/ssh/sshd_config.d/00-sandbox.conf /etc/ssh/authorized_keys.d /run/sshd", "rm -f /root/.ssh/authorized_keys", "clean_up", "OK the gateway is built and shuts down now", "shutdown -h now", ""]);
});
// To ssh-keygen all these forms are the same key, and so are the two RSA names below. The one with the carriage return only shows on Linux,
// because Git's tools on Windows drop it.
test.each([
  ["a Windows line end", `${key(1)}\r\n`],
  ["a tab in it", `${key(1).replace(" ", "\t")}\n`],
])("the runner may not hold the admin key with %s", (_what, runner) => {
  expect(gatewayAs(0, ADMIN, runner)).toBe("STOP admin.pub and runner.pub hold the same key\n");
});
test("the runner may not hold the admin key under the other name of an RSA key", () => {
  const rsa = Buffer.concat([Buffer.from("ssh-rsa"), Buffer.from([1, 0, 1]), Buffer.concat([Buffer.from([0]), Buffer.alloc(128, 0xc1)])].map(field)).toString("base64");
  expect(gatewayAs(0, `ssh-rsa ${rsa}\n`, `rsa-sha2-256 ${rsa}\n`)).toBe("STOP admin.pub and runner.pub hold the same key\n");
});
test.each([
  ["admin.pub", ADMIN + RUNNER, RUNNER],
  ["runner.pub", ADMIN, RUNNER + ADMIN],
  ["runner.pub", ADMIN, RUNNER + ADMIN.trimEnd()],
  ["runner.pub", ADMIN, `no-pty ${RUNNER}`],
  ["runner.pub", ADMIN, "no key\n"],
])("the gateway build refuses a bad %s", (name, admin, runner) => {
  expect(gatewayAs(0, admin, runner)).toEndWith(`STOP ${name} is not one public key\n`);
});
test.each([["admin.pub", `${key(1)} me@example.invalid\n`, RUNNER], ["runner.pub", ADMIN, `${key(2)} me@example.invalid\n`]])("the gateway build refuses a comment in %s", (name, admin, runner) => {
  expect(gatewayAs(0, admin, runner)).toBe(`STOP ${name} ${MORE}\n`);
});

test("root on the gateway takes the admin key and gate the runner's, both without a comment or a carriage return", () => {
  const dir = mkdtempSync(join(tmpdir(), "keys-"));
  folders.push(dir);
  const script = gateway({ "admin.pub": `${key(1)}\r\n`, "runner.pub": `${key(2)}\tsomeone@example.invalid\n` });
  expect(bash("-c", `. '${script}'; write_keys '${dir.replaceAll("\\", "/")}'`)).toEqual({ code: 0, out: "", err: "" });
  expect(readdirSync(dir).sort()).toEqual(["gate", "root"]);
  expect(readFileSync(join(dir, "root"), "utf8")).toBe(`${key(1)}\n`);
  expect(readFileSync(join(dir, "gate"), "utf8")).toBe(`${key(2)}\n`);
});
test("the gateway's sshd file forwards to one address and holds every value", () => {
  const { err, out } = gate("sshd_file");
  expect(err).toBe("");
  const rows = out.split("\n").map((l) => l.trim());
  expect(rows.filter((l) => l.startsWith("PermitOpen"))).toEqual(["PermitOpen 198.51.100.2:22"]);
  expect(rows.filter((l) => l.startsWith("AllowUsers"))).toEqual(["AllowUsers root@192.0.2.20 gate@192.0.2.20"]);
  expect(rows.filter((l) => l.startsWith("ListenAddress"))).toEqual(["ListenAddress 192.0.2.10"]);
  expect(rows.slice(0, rows.indexOf("Match User gate"))).toEqual(expect.arrayContaining(["PasswordAuthentication no", "KbdInteractiveAuthentication no"]));
  expect(rows.slice(rows.indexOf("Match User gate"))).toEqual(expect.arrayContaining(["ForceCommand /usr/local/bin/bun /opt/broker/gatectl.ts",
    "AllowTcpForwarding local", "AllowStreamLocalForwarding no", "PermitTTY no"]));
});
test("an sshd file with a name nobody fills in stops the build", () => {
  expect(gate(`echo 'Banner @NOBODY@' >> "$here/sshd-gate.conf"; sshd_file`)).toEqual({ code: 1, out: "", err: "STOP sshd-gate.conf has a name without a value\n" });
});
test("the worker takes only the runner's key, and sshd takes nothing but keys", () => {
  const dir = mkdtempSync(join(tmpdir(), "lock-")).replaceAll("\\", "/");
  folders.push(dir);
  const script = copy(undefined, { "runner.pub": RUNNER });
  const lock = (sshd: string) => bash("-c", `. '${script}'; install() { echo "install $*" | sed 's|${dir}|DIR|'; mkdir -p "\${!#}"; }; sshd() { echo "sshd $*"; ${sshd}; }; lock_ssh '${dir}/sshd.conf' '${dir}/ssh' '${dir}/run'; echo locked`);
  expect(lock("true")).toEqual({ code: 0, out: "install -d -m 700 DIR/ssh\ninstall -d DIR/run\nsshd -t\nlocked\n", err: "" });
  expect(readFileSync(`${dir}/ssh/authorized_keys`, "utf8")).toBe(`${key(2)}\n`);
  if (process.platform !== "win32") expect(statSync(`${dir}/ssh/authorized_keys`).mode & 0o777).toBe(0o600);
  expect(readFileSync(`${dir}/sshd.conf`, "utf8").trim().split("\n")).toEqual(["PasswordAuthentication no", "KbdInteractiveAuthentication no", "PermitRootLogin prohibit-password",
    "AllowUsers root", "AllowAgentForwarding no", "AllowTcpForwarding no", "X11Forwarding no"]);
  expect(lock("false")).toMatchObject({ code: 1, out: expect.stringMatching(/sshd -t\n$/) });
});
// What sshd makes of the file, asked of sshd itself. The key is made here, because reading the settings needs one.
const canAskSshd = process.platform === "linux" && Bun.which("sshd") !== null && existsSync("/run/sshd");
function askSshd(file: string, user: string) {
  const dir = mkdtempSync(join(tmpdir(), "sshd-"));
  folders.push(dir);
  Bun.spawnSync(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", join(dir, "host")]);
  // As on the machine: the file is included first, and Ubuntu's own settings follow.
  writeFileSync(join(dir, "first.conf"), file);
  writeFileSync(join(dir, "sshd_config"), `Include ${dir}/first.conf\nPasswordAuthentication yes\nX11Forwarding yes\nPermitRootLogin yes\nHostKey ${dir}/host\n`);
  return Bun.spawnSync([Bun.which("sshd")!, "-T", "-f", join(dir, "sshd_config"), "-C", `user=${user},host=h,addr=192.0.2.20`]).stdout.toString().split("\n");
}
test.skipIf(!canAskSshd)("sshd lets only root into the worker, only with a key, and forwards nothing", () => {
  expect(askSshd(call("worker_sshd_file").out, "root")).toEqual(expect.arrayContaining(["allowusers root", "permitrootlogin without-password", "passwordauthentication no",
    "kbdinteractiveauthentication no", "allowtcpforwarding no", "allowagentforwarding no", "x11forwarding no"]));
});
test.skipIf(!canAskSshd)("sshd holds gate to one command and one forward, and lets only root and gate in", () => {
  const ask = (user: string) => askSshd(gate("sshd_file").out, user);
  expect(ask("gate")).toEqual(expect.arrayContaining(["forcecommand /usr/local/bin/bun /opt/broker/gatectl.ts", "allowtcpforwarding local",
    "permitopen 198.51.100.2:22", "allowstreamlocalforwarding no", "allowagentforwarding no", "x11forwarding no", "permittunnel no", "permittty no"]));
  expect(ask("root")).toEqual(expect.arrayContaining(["passwordauthentication no", "kbdinteractiveauthentication no", "forcecommand none",
    "authorizedkeysfile /etc/ssh/authorized_keys.d/%u", "allowusers root@192.0.2.20", "allowusers gate@192.0.2.20", "listenaddress 192.0.2.10:22"]));
});

test("the gateway has a way out on the home card only", () => {
  const card = (name: string) => ({ match: { name }, dhcp4: false, dhcp6: false, "accept-ra": false, "link-local": [] });
  expect(Bun.YAML.parse(gate("gateway_network").out)).toEqual({ network: { version: 2, ethernets: {
    home: { ...card("en*s18"), addresses: ["192.0.2.10/24"], routes: [{ to: "default", via: "192.0.2.9" }], nameservers: { addresses: ["192.0.2.3"] } },
    sandbox: { ...card("en*s19"), addresses: ["198.51.100.1/28"] } } } });
});
// The names seen on the machine types pc and q35, and the name cloud-init gives the card during the build.
test.each([["ens18", ["home"]], ["enp2s18", ["home"]], ["ens19", ["sandbox"]], ["enp2s19", ["sandbox"]], ["eth0", []]])("the card %s belongs to %p", (name, sides) => {
  const cards = (Bun.YAML.parse(gate("gateway_network").out) as { network: { ethernets: Record<string, { match?: { name: string } }> } }).network.ethernets;
  expect(Object.keys(cards).filter((side) => new Bun.Glob(cards[side]!.match?.name ?? side).match(name))).toEqual(sides);
});
test.each(["api-key", "subscription"])("the broker listens on the sandbox side and knows the kind %s", (kind) => {
  const { builtAt, ...config } = JSON.parse(gate(`broker_config ${kind} ${"0a".repeat(32)}`).out);
  expect(config).toEqual({ listen: "198.51.100.1", port: 8787, kind, files: "0a".repeat(32) });
  expect(builtAt).toEndWith("Z");
  expect(Math.abs(Date.parse(builtAt) - Date.now())).toBeLessThan(60_000);
});
test("the probe calls the home device", () => expect(JSON.parse(gate("probe_config").out)).toEqual({ host: "192.0.2.9", port: 443 }));

test.each([
  ["whose parts are all there", "true", '{"error":"unknown"}', ""],
  ["with a part missing", "false", '{"error":"unknown"}', "STOP the broker is not complete\n"],
  ["whose gatectl.ts gives no answer", "true", "", "STOP gatectl.ts does not work\n"],
])("the build looks at a broker %s", (_what, built, answer, said) => {
  const run = gate(`cd() { :; }; bun() { ${built}; }; runuser() { echo '${answer}'; }; check_broker x; echo used`);
  expect(run).toEqual(said === "" ? { code: 0, out: "used\n", err: "" } : { code: 1, out: "", err: said });
});

// The broker's own files, put into a folder in place of the machine's.
test("the build puts the broker in place without its tests, and stops when its command does not answer", () => {
  const dir = mkdtempSync(join(tmpdir(), "broker-")).replaceAll("\\", "/");
  folders.push(dir);
  mkdirSync(`${dir}/units`);
  const values = GATE.trim().replaceAll("\n", " ");
  // A file that is on no list, beside the one that Bun would load it in place of. The hash does not cover it.
  const from = sandboxCopy((text) => text).replaceAll("\\", "/");
  writeFileSync(`${from}/broker/server.tsx`, "x");
  const build = (answer: string) => bash("-c", `. '${from}/image/gateway-setup.sh'; ${values}; opt='${dir}/opt/broker' etc='${dir}/etc' units='${dir}/units'
    mktemp() { mkdir -p '${dir}/tmp'; echo '${dir}/tmp'; }; install_bun() { :; }; cd() { :; }; runuser() { echo '${answer}'; }; systemctl() { echo "systemctl $*"; }; install_broker api-key`);
  expect(build('{"error":"unknown"}')).toEqual({ code: 0, out: "systemctl enable broker\n", err: "" });
  expect(readdirSync(`${dir}/opt/broker`).sort()).toEqual(filesOf("gateway").filter((f) => f.startsWith("broker/")).map((f) => f.slice(7)).sort());
  expect(readdirSync(`${dir}/opt`).sort()).toEqual(["broker", "json.ts"]);
  expect(JSON.parse(readFileSync(`${dir}/etc/config.json`, "utf8"))).toMatchObject({ listen: "198.51.100.1", kind: "api-key", files: filesHash("gateway") });
  expect(JSON.parse(readFileSync(`${dir}/etc/probe.json`, "utf8"))).toEqual({ host: "192.0.2.9", port: 443 });
  expect(readdirSync(`${dir}/units`)).toEqual(["broker.service"]);
  expect(build("")).toMatchObject({ code: 1, out: "", err: "STOP gatectl.ts does not work\n" });
});

// switch_ssh with stand-ins for sshd, systemd and the journal, writing to a folder of its own.
function switchSsh(journal: string, sshd = "true") {
  const dir = mkdtempSync(join(tmpdir(), "switch-"));
  folders.push(dir);
  const at = dir.replaceAll("\\", "/");
  writeFileSync(join(dir, "journalctl"), "");
  const run = gate(`sleep() { :; }; sshd() { ${sshd}; }; systemctl() { echo "$*" >> '${at}/systemctl'; }; journalctl() { echo "$*" >> '${at}/journalctl'; local head='Jan 01 00:00:00 h sshd[1]: '; [[ "$*" != *"--output=cat"* ]] || head=; ${journal}; }; switch_ssh '${at}/sshd.conf' '${at}/keys' '${at}/run'; echo switched`);
  return { ...run, kept: existsSync(join(dir, "sshd.conf")), systemctl: readFileSync(join(dir, "systemctl"), "utf8"), journalctl: readFileSync(join(dir, "journalctl"), "utf8") };
}
// ssh.socket reads the new address only after both steps before its start. Without them sshd stays on every address.
const RESTART = "daemon-reload\nstop ssh.socket ssh.service\nstart ssh.socket\n";
const accepted = (user: string, from: string, before = "") => `echo "$head"'${before}Accepted publickey for ${user} from ${from} port 50000 ssh2: ED25519 SHA256:x'`;
test("the new SSH settings stay once the administrator has logged in with them", () => {
  const run = switchSsh(`echo before; ${accepted("root", "192.0.2.20")}; echo after`);
  expect(run).toMatchObject({ code: 0, err: "", kept: true, systemctl: RESTART });
  expect(run.out).toEndWith("switched\n");
});
test("only a login after the switch counts", () => {
  const before = Math.floor(Date.now() / 1000);
  const asked = switchSsh(accepted("root", "192.0.2.20")).journalctl.match(/--since=@(\d+)/);
  expect(Number(asked?.[1])).toBeGreaterThanOrEqual(before);
});
test.each([
  ["nobody logs in", "true", "true"],
  ["only gate logs in", accepted("gate", "192.0.2.20"), "true"],
  ["root logs in from elsewhere", accepted("root", "192.0.2.21"), "true"],
  ["a refused user name reads like a login", accepted("root", "192.0.2.20", "Invalid user "), "true"],
  ["sshd does not take the file", accepted("root", "192.0.2.20"), "false"],
])("the old SSH settings come back when %s", (_what, journal, sshd) => {
  const run = switchSsh(journal, sshd);
  expect(run).toMatchObject({ code: 1, err: "STOP no new login as root worked, so the old SSH settings are back\n", kept: false });
  expect(run.out).not.toContain("switched");
  expect(run.systemctl).toBe(sshd === "true" ? RESTART + RESTART : RESTART);
});

test("the gateway script puts everything in its place, and the provider's key is no part of it", () => {
  const text = read("gateway-setup.sh");
  for (const part of ["/etc/ssh/authorized_keys.d", "/etc/ssh/sshd_config.d/00-sandbox.conf", "set_network", "systemctl enable broker"]) expect(text).toContain(part);
  expect(text).not.toContain(["s", "k-"].join(""));
  expect(text).not.toMatch(/\/credential\b/);
});
// The broker's memory holds the credential. The kernel ignores LimitCORE when it hands dumps to a program (man 5 core),
// and Ubuntu's apport sets one up at every boot, after the settings in /etc/sysctl.d.
test("the kernel forwards nothing, has no IPv6 and starts no program for a crash of the broker, and nothing sets one up at boot", () => {
  const dir = mkdtempSync(join(tmpdir(), "kernel-")).replaceAll("\\", "/");
  folders.push(dir);
  expect(gate(`${steps("systemctl", "sysctl")}; set_kernel '${dir}/x.conf'`)).toEqual({ code: 0, out: `systemctl mask --quiet apport.service\nsysctl --quiet --load=${dir}/x.conf\n`, err: "" });
  expect(readFileSync(`${dir}/x.conf`, "utf8").trim().split("\n")).toEqual(["net.ipv4.ip_forward=0", "net.ipv6.conf.all.disable_ipv6=1", "kernel.core_pattern=core"]);
});
test("the broker runs as its own user without rights, and starts again after every stop", () => {
  const rows = lines("broker.service");
  for (const row of ["User=broker", "Group=gate", "UMask=0007", "Restart=always", "StartLimitIntervalSec=0", "MemoryMax=700M", "LimitCORE=0", "NoNewPrivileges=yes", "ProtectSystem=strict", "ProtectHome=yes", "PrivateTmp=yes", "RuntimeDirectoryMode=0750", "CapabilityBoundingSet="]) expect(rows).toContain(row);
});

const README = readFileSync(join(import.meta.dir, "../README.md"), "utf8");
// Without them ssh takes a machine it has never met on its word, or asks a person who then says yes, and pipes the credential to it.
test("the credential goes only to a machine whose key is on file under the gateway's name", () => {
  const options = README.match(/^op read --no-newline <reference> \| ssh (.*) <gateway-admin> '/m)?.[1];
  expect(options).toBe("-o StrictHostKeyChecking=yes -o UserKnownHostsFile=<known hosts file> -o HostKeyAlias=sandbox-gateway");
  // The runner looks the gateway up under the same name, so one line in the file serves both.
  expect(readFileSync(join(import.meta.dir, "../remote.ts"), "utf8")).toContain('GATEWAY = "sandbox-gateway"');
});

// The part of the README's command that runs on the gateway, in a folder of its own. install and systemctl are stand-ins,
// because the user broker is not here.
function installCredential(value: string) {
  const dir = mkdtempSync(join(tmpdir(), "credential-"));
  folders.push(dir);
  writeFileSync(join(dir, "credential"), "old");
  const said = README.match(/^op read .* <gateway-admin> '(.*)'\r?$/m)![1]!;
  const stand = `cd '${dir.replaceAll("\\", "/")}'; touch calls; cd() { [ "$*" = /etc/sandbox-broker ]; }; systemctl() { echo "$*" >> calls; }
    install() { local to=\${*: -1}; echo "$to: \${*:1:$#-1}" >> calls; cat > "\${to##*/}"; }
    `;
  const run = Bun.spawnSync([posixBash(), "-c", stand + said], { stdin: Buffer.from(value) });
  const now = (name: string) => readFileSync(join(dir, name), "utf8");
  return { done: run.exitCode === 0, credential: now("credential"), calls: now("calls") };
}
const WRITTEN = "new: -m 0400 -o broker -g broker /dev/stdin\n";
test("a new credential is written beside the old one with its final owner and mode, and then takes its place", () => {
  expect(installCredential("fresh")).toEqual({ done: true, credential: "fresh", calls: `${WRITTEN}restart broker\n` });
});
test("a read that gave nothing keeps the old credential and says that it failed", () => {
  expect(installCredential("")).toEqual({ done: false, credential: "old", calls: WRITTEN });
});
