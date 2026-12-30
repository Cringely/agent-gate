import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseOpen } from "./broker/lease";
import { agentSeconds, loadConfig, parseConfig, readBorrowed } from "./config";
import { SandboxRefusal } from "./errors";
import example from "./config.example.json";

const ROOT = mkdtempSync(join(tmpdir(), "sandbox-config-"));
afterAll(() => rmSync(ROOT, { recursive: true, force: true }));
const folder = () => mkdtempSync(join(ROOT, "case-"));

// The example with every placeholder replaced by a documentation value.
function filled(): any {
  const c: any = structuredClone(example);
  c.agent.model = "claude-opus-5-6";
  Object.assign(c.proxmox, { url: "https://192.0.2.1:8006", node: "node1", tokenId: "runner@pve!sandbox", caFile: join(ROOT, "ca.pem"), secretCommand: ["pwsh", "-NoProfile", "-File", join(ROOT, "secret.ps1")] });
  Object.assign(c.ssh, { program: join(ROOT, "ssh"), gateway: "192.0.2.2", worker: "198.51.100.2", keyFile: join(ROOT, "key"), knownHostsFile: join(ROOT, "known_hosts") });
  c.probe.host = "192.0.2.9";
  Object.assign(c.paths, { stateDir: join(ROOT, "state"), publishHome: join(ROOT, "publish") });
  return c;
}
const parse = (change: (c: any) => void) => { const c = filled(); change(c); return parseConfig(JSON.stringify(c)); };

describe("parseConfig", () => {
  test("a filled example is accepted and comes back as it was", () => expect(parseConfig(JSON.stringify(filled()))).toEqual(filled()));
  test("the example itself refuses, placeholders and all", () => expect(() => parseConfig(JSON.stringify(example))).toThrow("config-invalid"));

  test.each<[string, (c: any) => void]>([
    ["an unknown key", (c) => { c.extra = 1; }], ["another repository", (c) => { c.repo = "owner/example"; }], ["plain http", (c) => { c.proxmox.url = "http://192.0.2.1:8006"; }],
    ["an unknown credential kind", (c) => { c.credentialKind = "both"; }], ["a model the broker does not know", (c) => { c.agent.model = "x"; }], ["a relative path", (c) => { c.paths.stateDir = "x"; }],
    ["a budget over the ceiling", (c) => { c.limits.budgetUsd = 101; }], ["a missing key", (c) => { delete c.limits.maxFailures; }],
    ["a lease that leaves the agent no time", (c) => { c.limits.leaseMinutes = 26; c.limits.checkSeconds = 60; }],
    ["another version", (c) => { c.version = 2; }], ["a model named like a built-in", (c) => { c.agent.model = "constructor"; }],
    ["an effort that reads as an option", (c) => { c.agent.effort = "--help"; }],
    // The client takes its default for a word it does not know, and only warns.
    ["an effort the client does not know", (c) => { c.agent.effort = "highest"; }], ["no turns", (c) => { c.agent.maxTurns = 0; }], ["half a turn", (c) => { c.agent.maxTurns = 1.5; }],
    // The address gets the Proxmox token.
    ["an address with a login", (c) => { c.proxmox.url = "https://192.0.2.1@example.test"; }], ["an address with a path", (c) => { c.proxmox.url = "https://192.0.2.1:8006/x"; }],
    ["an address with a query", (c) => { c.proxmox.url = "https://192.0.2.1:8006?x"; }], ["an address without a host", (c) => { c.proxmox.url = "https://"; }],
    ["a node with a slash", (c) => { c.proxmox.node = "a/b"; }], ["a machine number under 100", (c) => { c.proxmox.vmid = 99; }], ["a machine number as text", (c) => { c.proxmox.vmid = "100"; }],
    ["a token id with a line break", (c) => { c.proxmox.tokenId = `a@pve!b${String.fromCharCode(10)}c`; }], ["a token id that already holds the secret", (c) => { c.proxmox.tokenId = "a@pve!b=c"; }],
    ["no secret command", (c) => { c.proxmox.secretCommand = []; }], ["an empty word in the secret command", (c) => { c.proxmox.secretCommand = ["pwsh", ""]; }],
    ["a relative ssh program", (c) => { c.ssh.program = "ssh"; }], ["a host that reads as an ssh option", (c) => { c.ssh.gateway = "-v"; }], ["a worker that reads as an ssh option", (c) => { c.ssh.worker = "-v"; }],
    ["a host with a second line", (c) => { c.ssh.worker = `192.0.2.3${String.fromCharCode(10)}ProxyCommand x`; }],
    ["a path with a quote, which would end it in the ssh config", (c) => { c.ssh.keyFile = join(ROOT, 'a"b'); }], ["a path with a hidden character", (c) => { c.paths.publishHome += String.fromCharCode(0x200b); }],
    ...["router.example", "localhost", "0.0.0.0", "127.0.0.1", "224.0.0.1", "255.255.255.255", "192.0.2.09", "192.0.2", "2001:db8::9", "::1", ""].map((host): [string, (c: any) => void] => [`"${host}" as the device to probe`, (c) => { c.probe.host = host; }]),
    ["port 0", (c) => { c.probe.port = 0; }], ["port 65536", (c) => { c.probe.port = 65536; }],
    ["a list in place of an object", (c) => { c.limits = []; }], ["null in place of an object", (c) => { c.probe = null; }], ["an unknown inner key", (c) => { c.ssh.port = 22; }],
  ])("%s refuses", (_name, change) => {
    expect(() => parse(change)).toThrow(SandboxRefusal);
    expect(() => parse(change)).toThrow("config-invalid");
  });

  // ssh reads "%d" as the home folder and "${HOME}" as a variable, and a shell reads the way to the worker.
  test("a path that ssh or a shell would change refuses", () => {
    const places: ((c: any, path: string) => void)[] = [(c, p) => { c.ssh.program = p; }, (c, p) => { c.ssh.keyFile = p; }, (c, p) => { c.ssh.knownHostsFile = p; }, (c, p) => { c.paths.stateDir = p; }];
    for (const put of places) {
      for (const name of ['a"b', "%d", "${HOME}", "$(id)", "`id`"]) expect(() => parse((c) => put(c, join(ROOT, name)))).toThrow("config-invalid");
      expect(() => parse((c) => put(c, join(ROOT, "a b")))).not.toThrow();
    }
  });

  // Within quotes ssh reads it as an escape. On Windows it is only the separator, and remote.ts writes a slash for it.
  test.skipIf(process.platform === "win32")("a path with a backslash refuses where a file's name can hold one", () => {
    for (const key of ["program", "keyFile", "knownHostsFile"]) expect(() => parse((c) => { c.ssh[key] = `/x/a${String.fromCharCode(92)}b`; })).toThrow("config-invalid");
  });
  test("every effort that the client lists is accepted", () => { for (const effort of ["low", "medium", "high", "xhigh", "max"]) expect(parse((c) => { c.agent.effort = effort; }).agent.effort).toBe(effort as any); });

  // checkSeconds and the lease are far enough apart here that only the limit under test can refuse.
  test.each([["leaseMinutes", 27, 1440], ["maxInFlight", 1, 16], ["maxFailures", 1, 100], ["maxFailedRuns", 1, 10], ["checkSeconds", 60, 7200]] as const)(
    "%s holds whole numbers from %i to %i", (name, min, max) => {
      const set = (value: unknown) => () => parse((c) => { Object.assign(c.limits, { leaseMinutes: name === "checkSeconds" ? 1440 : 480, checkSeconds: 60, [name]: value }); });
      for (const good of [min, max]) expect(set(good)().limits[name]).toBe(good);
      for (const bad of [min - 1, max + 1, min + 0.5, String(min), null, true]) expect(set(bad)).toThrow("config-invalid");
    });
  test("the budget may be a fraction above 0 and up to 100", () => {
    const set = (value: unknown) => () => parse((c) => { c.limits.budgetUsd = value; });
    for (const good of [0.5, 100]) expect(set(good)().limits.budgetUsd).toBe(good);
    for (const bad of [0, -1, 100.01, "10", null]) expect(set(bad)).toThrow("config-invalid");
  });
  test("the broker opens a lease with any limits that pass here", () => {
    for (const change of [{ leaseMinutes: 27, budgetUsd: 0.01, maxInFlight: 1, maxFailures: 1 }, { leaseMinutes: 1440, budgetUsd: 100, maxInFlight: 16, maxFailures: 100 }]) {
      const { leaseMinutes: minutes, budgetUsd, maxInFlight, maxFailures } = parse((c) => Object.assign(c.limits, { checkSeconds: 60, ...change })).limits;
      expect(() => parseOpen({ run: "0123456789ab", minutes, budgetUsd, maxInFlight, maxFailures })).not.toThrow();
    }
  });

  test("the shortest lease leaves the agent 300 seconds", () => { const c = filled(); c.limits.leaseMinutes = 27; c.limits.checkSeconds = 60; expect(agentSeconds(parseConfig(JSON.stringify(c)).limits)).toBe(300); });
  test("a repeated key refuses", () => expect(() => parseConfig(`{"version":1,${JSON.stringify(filled()).slice(1)}`)).toThrow("config-invalid"));
  test.each([["no JSON", "{"], ["nothing", ""], ["a list", "[]"], ["null", "null"], ["nesting too deep to walk", `{"version":${"[".repeat(32_000)}${"]".repeat(32_000)}}`]])(
    "%s refuses", (_name, raw) => expect(() => parseConfig(raw)).toThrow("config-invalid"));
  test("both credential kinds are accepted", () => { for (const k of ["api-key", "subscription"]) expect(parseConfig(JSON.stringify({ ...filled(), credentialKind: k })).credentialKind).toBe(k as any); });
});

describe("loadConfig", () => {
  const save = (dir: string, content: string | Uint8Array) => { writeFileSync(join(dir, "sandbox.json"), content); return join(dir, "sandbox.json"); };
  // The key that filled() names. What stands in it is not looked at.
  beforeAll(() => writeFileSync(join(ROOT, "key"), "made up"));
  test("a file outside every checkout is read", () => expect(loadConfig(save(folder(), JSON.stringify(filled())))).toEqual(filled()));
  test("a file in a checkout, a missing one, a relative path, a large one and broken UTF-8 refuse", () => {
    const checkout = folder(), good = JSON.stringify(filled());
    mkdirSync(join(checkout, ".git"));
    // In a word of the secret command, where the replacement character a lenient reader puts there would pass.
    const broken = Buffer.from(good.replace("-NoProfile", "-NoProfil?"));
    broken[broken.indexOf("-NoProfil?") + 9] = 0xff;
    for (const path of [save(checkout, good), join(ROOT, "absent.json"), "sandbox.json", save(folder(), good + " ".repeat(65_536)), save(folder(), broken)]) expect(() => loadConfig(path)).toThrow("config-invalid");
  });
});

describe("the runner's key file", () => {
  const load = (keyFile: string) => { const c = filled(), file = join(folder(), "sandbox.json"); c.ssh.keyFile = keyFile; writeFileSync(file, JSON.stringify(c)); return () => loadConfig(file); };
  const keyIn = (dir: string) => { mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, "key"), "made up"); return join(dir, "key"); };
  test("may lie in any folder outside every checkout", () => expect(load(keyIn(folder()))().ssh.keyFile).toEndWith("key"));
  test("in a checkout, a folder below one or a worktree refuses, and so does one that is no file", () => {
    const checkout = folder(), worktree = folder();
    mkdirSync(join(checkout, ".git")); writeFileSync(join(worktree, ".git"), "gitdir: elsewhere");
    for (const file of [keyIn(checkout), keyIn(join(checkout, "a", "b")), keyIn(worktree), folder(), join(ROOT, "absent-key")]) expect(load(file)).toThrow("config-invalid");
  });
  test("behind a link refuses, wherever the link leads", () => {
    const checkout = folder(), at = folder(), key = keyIn(checkout);
    mkdirSync(join(checkout, ".git"));
    // A junction needs no right of its own on Windows. The folder's name is outside, and the key is not.
    symlinkSync(checkout, join(at, "linked"), "junction");
    expect(readFileSync(join(at, "linked", "key"), "utf8")).toBe(readFileSync(key, "utf8"));
    expect(load(join(at, "linked", "key"))).toThrow("config-invalid");
  });
});

describe("readBorrowed", () => {
  const REPO = "Cringely/agent-harness-core";
  // Both files in the shape tools/publish and tools/pr-review of agent-harness-core read, with keys this code does not use.
  function files(change: (publish: any, hub: any) => void = () => {}) {
    const dir = folder(), hubConfig = join(dir, "hub.json");
    const publish: any = {
      owners: { cringely: { gitName: "Example", gitEmail: "example@example.invalid", ghUser: "example-login" }, other: { gitName: "Other", gitEmail: "other@example.invalid", ghUser: "other-login" } },
      reviewers: { [REPO]: { keyCommand: ["key"], checkout: join(dir, "clone"), termsFile: join(dir, "terms.json"), policyFile: hubConfig, stateDir: join(dir, "hub") } },
    };
    const entry = (repo: string, app: string, maxDiffBytes: number) => ({ repo, app, mode: "post", requiredChecks: [{ name: "test", appSlug: "github-actions" }, { name: "secret scan", appSlug: "github-actions" }], maxDiffBytes });
    const hub: any = { version: 1, apps: { other: { botUserId: 1001 }, reviewer: { botUserId: 1002 } }, repos: [entry("owner/example", "other", 5), entry(REPO, "reviewer", 600_000)] };
    change(publish, hub);
    writeFileSync(join(dir, "config.json"), JSON.stringify(publish));
    writeFileSync(hubConfig, JSON.stringify(hub));
    return { dir, hubConfig, config: parse((c) => { c.paths.publishHome = dir; }) };
  }

  test("every value comes from the entry of this repository", () => {
    const { dir, hubConfig, config } = files();
    expect(readBorrowed(config)).toEqual({
      owner: { gitName: "Example", gitEmail: "example@example.invalid", ghUser: "example-login" }, toolClone: join(dir, "clone"), termsFile: join(dir, "terms.json"),
      hubConfig, maxDiffBytes: 600_000, requiredChecks: ["test", "secret scan"], botUserId: 1002,
    });
  });
  test("the reviewer's limit is read from the hub config, not known here", () => {
    for (const limit of [600_000, 1234]) expect(readBorrowed(files((_p, hub) => { hub.repos[1].maxDiffBytes = limit; }).config).maxDiffBytes).toBe(limit);
  });
  test("repository and owner names match in any letter case, as they do for the tools that own the files", () => {
    const { config } = files((p, hub) => { p.reviewers = { [REPO.toLowerCase()]: p.reviewers[REPO] }; hub.repos[1].repo = REPO.toUpperCase(); });
    expect(readBorrowed(config).botUserId).toBe(1002);
  });

  test.each<[string, (publish: any, hub: any) => void]>([
    ["no owner", (p) => { delete p.owners.cringely; }], ["two spellings of the owner", (p) => { p.owners.CRINGELY = p.owners.other; }], ["no reviewer entry", (p) => { p.reviewers = {}; }],
    ["a git name with a line break", (p) => { p.owners.cringely.gitName = `a${String.fromCharCode(10)}b`; }], ["no email", (p) => { p.owners.cringely.gitEmail = "none"; }],
    ["a login with shell characters", (p) => { p.owners.cringely.ghUser = "a;b"; }],
    ["a relative clone", (p) => { p.reviewers[REPO].checkout = "clone"; }], ["no term list", (p) => { delete p.reviewers[REPO].termsFile; }], ["no hub config", (p) => { delete p.reviewers[REPO].policyFile; }],
    ["no hub entry", (_p, h) => { h.repos.pop(); }], ["two hub entries", (_p, h) => { h.repos.push(h.repos[1]); }], ["an app that is not declared", (_p, h) => { h.repos[1].app = "toString"; }],
    ["another hub version", (_p, h) => { h.version = 2; }], ["no diff limit", (_p, h) => { delete h.repos[1].maxDiffBytes; }], ["a diff limit of 0", (_p, h) => { h.repos[1].maxDiffBytes = 0; }],
    ["no required check", (_p, h) => { h.repos[1].requiredChecks = []; }], ["a check without a name", (_p, h) => { h.repos[1].requiredChecks[0] = { appSlug: "github-actions" }; }],
    ["a bot id that is text", (_p, h) => { h.apps.reviewer.botUserId = "1002"; }],
  ])("%s refuses", (_name, change) => expect(() => readBorrowed(files(change).config)).toThrow("config-invalid"));

  test("a missing file, broken JSON, a repeated key and a file in a checkout refuse", () => {
    const missing = files(), broken = files(), repeated = files(), inside = files();
    rmSync(missing.hubConfig);
    writeFileSync(join(broken.dir, "config.json"), "{");
    writeFileSync(repeated.hubConfig, '{"version":1,"version":1}');
    mkdirSync(join(inside.dir, ".git"));
    for (const { config } of [missing, broken, repeated, inside]) expect(() => readBorrowed(config)).toThrow("config-invalid");
  });
});
