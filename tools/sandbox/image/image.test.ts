// The two images' files, read and run without changing the machine. job.test.ts runs a whole job.
import { afterEach, expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { posixBash } from "../../../test/posix-sh";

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
const NET = "GATEWAY_SBX_IP=192.0.2.1\nBROKER_PORT=8080\nWORKER_IP=192.0.2.2\nSBX_PREFIX=24\n";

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
function mainAs(uid: number, key: string) {
  const script = copy(undefined, { "worker.env": NET, "runner.pub": key, "harness.tar": "x" });
  writeFileSync(join(script, "../../broker/probe.ts"), "x");
  return bash("-c", `. '${script}'; id() { echo ${uid}; }; check_cpu() { stop "at the processor"; }; main api-key`).err;
}
test("the build goes on as root with one public key", () => expect(mainAs(0, KEY)).toBe("STOP at the processor\n"));
test("the build refuses to run without root", () => expect(mainAs(1000, KEY)).toBe("STOP this needs root\n"));
test.each([["two keys", KEY + KEY], ["something else", "no key\n"]])("the build refuses a runner.pub with %s", (_what, key) => {
  expect(mainAs(0, key)).toEndWith("STOP runner.pub is not one public key\n");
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
test.skipIf(Bun.which("jq") === null)("managed settings carry claude.env, the broker's address and one dummy", () => {
  const shared = Object.fromEntries(lines("claude.env").map((l) => l.split(/=(.*)/s).slice(0, 2)));
  delete shared.ANTHROPIC_AUTH_TOKEN;
  for (const [kind, name] of [["api-key", "ANTHROPIC_AUTH_TOKEN"], ["subscription", "CLAUDE_CODE_OAUTH_TOKEN"]]) {
    const run = call(`managed_settings ${kind} http://192.0.2.1:8080`);
    expect(run.err).toBe("");
    expect(JSON.parse(run.out)).toEqual({
      env: { ...shared, [name!]: "sandbox-dummy", ANTHROPIC_BASE_URL: "http://192.0.2.1:8080" },
      allowedProviders: ["customEndpoint"],
      skipWebFetchPreflight: true,
    });
  }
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
