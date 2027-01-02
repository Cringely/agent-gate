// The host scripts and templates, with stand-ins for every Proxmox command. Nothing here touches a host.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { posixBash } from "../../../test/posix-sh";
import { readValues, render, renderAll } from "./render";

// Each test starts at least one shell, and on a busy Windows machine one of them took 26 seconds.
setDefaultTimeout(60_000);

const read = (name: string) => readFileSync(join(import.meta.dir, name), "utf8");
const VALUES = readValues(read("host.env.example"));
const FILES = renderAll(VALUES);
const rows = (text: string) => text.split("\n").map((l) => l.trim()).filter((l) => l !== "" && !l.startsWith("#"));
const scripts = readdirSync(import.meta.dir).filter((f) => f.endsWith(".sh")).sort();
const templates = readdirSync(import.meta.dir).filter((f) => f.endsWith(".tmpl")).sort();

const folders: string[] = [];
afterEach(() => { for (const f of folders.splice(0)) rmSync(f, { recursive: true, force: true }); });
function folder(files: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "host-")).replaceAll("\\", "/");
  folders.push(dir);
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  return dir;
}
function bash(args: string[], stdin = "", env: Record<string, string> = {}) {
  const run = Bun.spawnSync([posixBash(), ...args], { stdin: Buffer.from(stdin), env: { ...process.env, ...env } });
  return { code: run.exitCode, out: run.stdout.toString(), err: run.stderr.toString() };
}
// Runs a rendered script's main with stand-ins. Each stand-in made by log() writes its call to the file calls.
const log = (...names: string[]) => names.map((n) => `${n}() { echo "${n} $*" >> "$at/calls"; }`).join("\n");
const HOSTNAME = `hostname() { echo ${VALUES.NODE}; }`;
function play(script: string, args: string, setup: string, files: Record<string, string> = {}, values = VALUES) {
  const at = folder({ ...renderAll(values), ...files });
  const run = bash(["-c", `. '${at}/${script}'\nat='${at}'\n(cd "$at" && pwd) > "$at/pwd"\nsleep() { :; }\n${HOSTNAME}\n${setup}\nmain ${args}`]);
  // The folder of the scripts reads HERE, because Git Bash writes it another way than Bun.
  const here = readFileSync(join(at, "pwd"), "utf8").trim();
  const text = (f: string) => readFileSync(join(at, f), "utf8").replaceAll(here, "HERE").replaceAll(at, "HERE");
  const has = (f: string) => existsSync(join(at, f));
  return { ...run, at, has, text, calls: has("calls") ? rows(text("calls")) : [] };
}
// What must not show up on success. The numbers of the machines are left out where the plan asks for them.
const PRIVATE = Object.entries(VALUES).filter(([name]) => /_IP$|_BRIDGE$|_USER$|^NODE$|^STORAGE$|^SNIPPETS$|^ROUTER$|^WORKSTATION$|^RESOLVER$|^PROBE_HOST$/.test(name)).map(([, v]) => v);
const quiet = (text: string) => { for (const value of PRIVATE) expect(text).not.toContain(value); };

// render.ts
test("render fills in every name", () => expect(render("a @X@ b @Y_2@@X@", { X: "1", Y_2: "z/9.8:7_-" })).toBe("a 1 b z/9.8:7_-1"));
test("render leaves out what is no name", () => expect(render("a@b @x@ $@ me@", {})).toBe("a@b @x@ $@ me@"));
test.each(["X", "CONSTRUCTOR"])("render refuses the name %s without a value", (name) => expect(() => render(`@${name}@`, {})).toThrow(`${name} has no value`));
test.each(["", "a b", "a\nb", "a\n", "$(id)", "a;b", "a'b", "a@b", "x".repeat(65), "é"])("render refuses the value %p, and does not repeat it", (value) => {
  let said = "";
  try { render("@X@", { X: value }); } catch (error) { said = (error as Error).message; }
  expect(said).toBe("X has a value that is not allowed");
});
test.each(["0.0.0.0", "0.0.0.0/0", "192.0.2.0/24", "192.0.2.256", "example", "::"])("render refuses %s where one address belongs", (value) => {
  for (const name of ["WORKSTATION", "ROUTER", "RESOLVER", "WORKER_IP"]) expect(() => render(`@${name}@`, { [name]: value })).toThrow(`${name} has a value that is not allowed`);
});
test.each(["", "0", "x", "9 02", "-1", "902:"])("render refuses %p where a number belongs", (value) => {
  for (const name of ["WORKER_ID", "BROKER_PORT", "SBX_PREFIX", "VLAN_TAG", "WORKER_DISK_GB"]) expect(() => render(`@${name}@`, { [name]: value })).toThrow(`${name} has a value that is not allowed`);
});
test.each(["nic0", "enp2s0f1np1", "eno1.30", ""])("render takes %p for the router's card", (value) => expect(render("@ROUTER_CARD@", { ROUTER_CARD: value })).toBe(value));
test.each(["nic0 nic1", "nic0,nic1", "*", "-nic0", "x".repeat(16), "nic0/1"])("render refuses %p for the router's card", (value) => expect(() => render("@ROUTER_CARD@", { ROUTER_CARD: value })).toThrow("ROUTER_CARD has a value that is not allowed"));
test.each(["router.example", "0.0.0.0", "127.0.0.1", "224.0.0.1", "255.255.255.255", "2001:db8::9"])("render refuses %s for the device to probe, although no template holds it", (value) =>
  expect(() => renderAll({ ...VALUES, PROBE_HOST: value })).toThrow("PROBE_HOST has a value that is not allowed"));
// The home network of the example is 192.0.2.0/24. A router between the gateway and the device could be what drops the call.
const NOT_THERE = "PROBE_HOST is not another device in the home network";
test.each<[string, Record<string, string>]>([
  ["in another network", { PROBE_HOST: "198.51.100.9" }], ["just past the network", { PROBE_HOST: "192.0.3.1" }], ["just past a smaller network", { HOME_PREFIX: "28", PROBE_HOST: "192.0.2.17" }],
  ["that is the network", { PROBE_HOST: "192.0.2.0" }], ["that is everybody in the network", { PROBE_HOST: "192.0.2.255" }], ["that is everybody in a smaller one", { HOME_PREFIX: "28", PROBE_HOST: "192.0.2.15" }],
  ["that is the gateway", { PROBE_HOST: VALUES.GATEWAY_HOME_IP! }], ["that is the worker while it is built", { PROBE_HOST: VALUES.BUILD_IP! }], ["that is the workstation", { PROBE_HOST: VALUES.WORKSTATION! }],
  ["in a network without room for one", { HOME_PREFIX: "31" }], ["in a network of a length that no network has", { HOME_PREFIX: "33" }],
])("render refuses a device to probe %s", (_what, change) => expect(() => renderAll({ ...VALUES, ...change })).toThrow(NOT_THERE));
test.each([["192.0.2.1", "28"], ["192.0.2.10", "30"], ["192.0.3.1", "23"]])("render refuses a device to probe that lies in the sandbox network of %s/%s", (address, prefix) =>
  expect(() => renderAll({ ...VALUES, GATEWAY_SBX_IP: address, SBX_PREFIX: prefix })).toThrow("PROBE_HOST lies in the sandbox network"));
test("render takes the first and the last device of the network, and one in a wide network", () => {
  for (const change of [{ PROBE_HOST: "192.0.2.1" }, { PROBE_HOST: "192.0.2.254" }, { HOME_PREFIX: "28", PROBE_HOST: "192.0.2.14" }, { HOME_PREFIX: "16", PROBE_HOST: "192.0.200.0" }]) expect(() => renderAll({ ...VALUES, ...change })).not.toThrow();
});
test.each(["PROBE_HOST", "HOME_PREFIX", "GATEWAY_HOME_IP", "BUILD_IP", "WORKSTATION"])("render refuses a host.env without %s", (name) => {
  const { [name]: _, ...rest } = VALUES;
  expect(() => renderAll(rest as Record<string, string>)).toThrow(`${name} has no value`);
});
test("host.env may have comments and Windows line ends, but no name twice", () => {
  expect(readValues("# x\r\nA=1 # one\r\n\r\nB=2\r\n")).toEqual({ A: "1", B: "2" });
  expect(() => readValues("A=1\nB=2\nA=3\n")).toThrow("A is there twice");
});
test("the templates of the plan are all here", () => expect(templates).toEqual(["build.fw.tmpl", "gateway.fw.tmpl", "sandbox-host.nft.tmpl", "worker.fw.tmpl"]));
test.each([...templates, ...scripts])("%s renders with host.env.example", (name) => {
  const text = render(read(name), VALUES);
  expect(text).not.toMatch(/@[A-Z][A-Z0-9_]*@/);
});
test("host.env.example has the names of the plan and only documentation addresses", () => {
  expect(Object.keys(VALUES).sort()).toEqual(["HOME_BRIDGE", "SBX_BRIDGE", "VLAN_TAG", "NODE", "STORAGE", "SNIPPETS", "MACHINE", "NIC_MODEL", "GATEWAY_ID", "WORKER_ID",
    "GATEWAY_HOME_IP", "BUILD_IP", "HOME_PREFIX", "ROUTER", "GATEWAY_SBX_IP", "WORKER_IP", "SBX_PREFIX", "WORKSTATION", "RESOLVER", "BROKER_PORT",
    "WORKER_DISK_GB", "ROUTER_CARD", "PROBE_HOST", "PROBE_PORT", "RUNNER_USER", "RUNNER_TOKEN_NAME"].sort());
  for (const address of read("host.env.example").match(/\d+\.\d+\.\d+\.\d+/g)!) expect(address).toMatch(/^(192\.0\.2|198\.51\.100|203\.0\.113)\./);
});
test("a run of render.ts writes a new folder and never into an old one", () => {
  const at = folder({ "host.env": read("host.env.example") });
  const run = () => Bun.spawnSync([process.execPath, join(import.meta.dir, "render.ts"), `${at}/host.env`, `${at}/out`]);
  expect(run().exitCode).toBe(0);
  expect(readdirSync(`${at}/out`).sort()).toEqual([...scripts, "build-gateway.fw", "build-worker.fw", "gateway.fw", "worker.fw", "sandbox-host.nft", "pins.env"].sort());
  for (const f of readdirSync(`${at}/out`)) expect(readFileSync(`${at}/out/${f}`, "utf8")).not.toContain("\r");
  expect(run().exitCode).toBe(1);
});

// The machines' firewall files.
const DROPS = ["0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16", "172.16.0.0/12", "192.168.0.0/16", "224.0.0.0/3", "fe80::/10", "fc00::/7", "ff00::/8", "2000::/3"];
const OPTIONS = ["enable: 1", "policy_in: DROP", "policy_out: DROP", "dhcp: 0", "ndp: 0", "radv: 0", "macfilter: 1", "ipfilter: 1", "layer2_protocols: ARP"];
const section = (file: string, name: string) => {
  const all = rows(FILES[file]!), start = all.indexOf(`[${name}]`);
  expect(start).toBeGreaterThanOrEqual(0);
  const end = all.findIndex((l, i) => i > start && l.startsWith("["));
  return all.slice(start + 1, end < 0 ? undefined : end);
};
const rules = (file: string, start: string) => section(file, "RULES").filter((r) => r.startsWith(start));
test.each([
  ["gateway.fw", { net0: VALUES.GATEWAY_HOME_IP, net1: VALUES.GATEWAY_SBX_IP }],
  ["worker.fw", { net0: VALUES.WORKER_IP }],
  ["build-gateway.fw", { net0: VALUES.GATEWAY_HOME_IP }],
  ["build-worker.fw", { net0: VALUES.BUILD_IP }],
] as [string, Record<string, string>][])("%s has every switch on and one address for each card", (file, cards) => {
  expect(section(file, "OPTIONS")).toEqual(OPTIONS);
  expect(rows(FILES[file]!).filter((l) => l.startsWith("[IPSET"))).toEqual(Object.keys(cards).map((c) => `[IPSET ipfilter-${c}]`));
  for (const [card, address] of Object.entries(cards)) expect(section(file, `IPSET ipfilter-${card}`)).toEqual([address]);
});
test.each(["gateway.fw", "build-gateway.fw", "build-worker.fw"])("%s drops every private range before it accepts anything", (file) => {
  const out = rules(file, "OUT");
  expect(out.slice(0, DROPS.length)).toEqual(DROPS.map((range) => `OUT DROP -i net0 -dest ${range}`));
  expect(out.slice(DROPS.length).filter((r) => !r.startsWith("OUT ACCEPT"))).toEqual(["OUT DROP"]);
});
// Without these, Proxmox lets two kinds of ICMP through before its policy drops the rest.
test.each(["gateway.fw", "worker.fw", "build-gateway.fw", "build-worker.fw"])("%s ends with a drop for each direction", (file) => {
  expect(section(file, "RULES").slice(-2)).toEqual(["OUT DROP", "IN DROP"]);
});
test("the gateway reaches the resolver, the provider and the worker's SSH, and nothing else", () => {
  const home = `-i net0 -source ${VALUES.GATEWAY_HOME_IP}`;
  expect(rules("gateway.fw", "OUT ACCEPT")).toEqual([
    `OUT ACCEPT ${home} -dest ${VALUES.RESOLVER} -p udp -dport 53`,
    `OUT ACCEPT ${home} -dest ${VALUES.RESOLVER} -p tcp -dport 53`,
    `OUT ACCEPT ${home} -dest 160.79.104.0/23 -p tcp -dport 443`,
    `OUT ACCEPT ${home} -dest 153.61.224.0/22 -p tcp -dport 443`,
    `OUT ACCEPT -i net1 -dest ${VALUES.WORKER_IP} -p tcp -dport 22`,
  ]);
  expect(rules("gateway.fw", "IN")).toEqual([
    `IN ACCEPT -i net0 -source ${VALUES.WORKSTATION} -p tcp -dport 22`,
    `IN ACCEPT -i net1 -source ${VALUES.WORKER_IP} -p tcp -dport ${VALUES.BROKER_PORT}`,
    "IN DROP",
  ]);
});
// The gateway's rule for the broker names no source port, and this one does. The worker's probe rests on that difference.
test("the worker reaches the broker only, and drops what the policy would let through", () => {
  expect(section("worker.fw", "RULES")).toEqual([
    `OUT ACCEPT -i net0 -source ${VALUES.WORKER_IP} -dest ${VALUES.GATEWAY_SBX_IP} -p tcp -dport ${VALUES.BROKER_PORT} -sport 1024:65535`,
    `IN ACCEPT -i net0 -source ${VALUES.GATEWAY_SBX_IP} -p tcp -dport 22`,
    "OUT DROP",
    "IN DROP",
  ]);
});
test.each([["build-gateway.fw", VALUES.GATEWAY_HOME_IP], ["build-worker.fw", VALUES.BUILD_IP]])("%s opens the web, DNS and the workstation's SSH", (file, address) => {
  const from = `OUT ACCEPT -i net0 -source ${address}`;
  expect(rules(file, "OUT ACCEPT")).toEqual([`${from} -p tcp -dport 80`, `${from} -p tcp -dport 443`, `${from} -p udp -dport 53`, `${from} -p tcp -dport 53`]);
  expect(rules(file, "IN")).toEqual([`IN ACCEPT -i net0 -source ${VALUES.WORKSTATION} -p tcp -dport 22`, "IN DROP"]);
});

// The host's own rule.
test("the host drops what comes from the sandbox bridge, from each card and from its firewall bridge, ARP too", () => {
  const nft = rows(FILES["sandbox-host.nft"]!), w = VALUES.WORKER_ID, g = VALUES.GATEWAY_ID, b = VALUES.SBX_BRIDGE;
  expect(nft.slice(0, 5)).toEqual(["table inet sandbox_host", "delete table inet sandbox_host", "table arp sandbox_host", "delete table arp sandbox_host", "table inet sandbox_host {"]);
  const input = ["chain input {", "type filter hook input priority -300; policy accept;",
    `iifname { "${b}", "fwbr${w}i0", "fwbr${g}i0", "fwbr${g}i1", "tap${w}i0", "tap${g}i0", "tap${g}i1" } counter drop`, "}"];
  expect(nft.slice(nft.indexOf("chain input {"), nft.indexOf("chain forward {"))).toEqual(input);
  expect(nft.slice(nft.indexOf("table arp sandbox_host {"))).toEqual(["table arp sandbox_host {", ...input, "}"]);
  expect(nft.slice(nft.indexOf("chain forward {"), nft.indexOf("chain forward {") + 11)).toEqual(["chain forward {", "type filter hook forward priority -300; policy accept;",
    `iifname "${b}" oifname != "${b}" counter drop`, `oifname "${b}" iifname != "${b}" counter drop`,
    // What a machine sends to the hardware address of its own firewall bridge, which the host would route.
    ...[`fwbr${w}i0`, `fwbr${g}i0`, `fwbr${g}i1`].map((c) => `iifname "${c}" oifname != "${c}" counter drop`),
    ...[`fwbr${w}i0`, `fwbr${g}i0`, `fwbr${g}i1`].map((c) => `oifname "${c}" iifname != "${c}" counter drop`), "}"]);
});
test.skipIf(process.platform !== "linux" || Bun.which("nft") === null || process.getuid!() !== 0)("nft can read the file", () => {
  const at = folder({ "x.nft": FILES["sandbox-host.nft"]! });
  const run = Bun.spawnSync(["nft", "-c", "-f", `${at}/x.nft`]);
  expect(run.stderr.toString()).toBe("");
  expect(run.exitCode).toBe(0);
});

// All scripts.
test("the scripts of the plan are all here", () => expect(scripts).toEqual(["api-token.sh", "host-watch.sh", "net-down.sh", "net-up.sh", "preflight.sh", "start-check.sh", "vm-build.sh", "vm-finish.sh"]));
test.each(scripts)("bash can parse %s", (name) => expect(bash(["-n", join(import.meta.dir, name).replaceAll("\\", "/")])).toEqual({ code: 0, out: "", err: "" }));
test.each(scripts)("%s never opens the host up, and only names the sandbox's own machines", (name) => {
  const text = read(name);
  expect(text).not.toMatch(/pve-firewall stop|flush ruleset|ifreload|set -x/);
  for (const line of rows(text)) {
    for (const [, verb, target] of line.matchAll(/(?<![\w-])qm (create|destroy|start|stop|set|snapshot|status|config|disk resize) (\S+)/g))
      expect(`${verb} ${target}`).toMatch(/^[a-z ]+ ("\$id"|"\$GATEWAY_ID"|"\$WORKER_ID")$/);
  }
});
test.each(["net-up.sh", "net-down.sh", "vm-build.sh gateway", "vm-finish.sh gateway", "api-token.sh", "host-watch.sh start-gateway", "host-watch.sh timer-on"])("%s stops on another host", (command) => {
  const [script, args = ""] = command.split(" ");
  const run = play(script!, args, `hostname() { echo elsewhere; }\n${log("qm", "ifup", "ifdown", "nft", "pveum", "systemctl", "systemd-run", "pvesh")}`);
  expect(run).toMatchObject({ code: 1, out: "", err: "STOP this is not the host that host.env names\n", calls: [] });
});
test.each(["vm-build.sh", "vm-finish.sh"])("%s refuses other machines", (script) => {
  for (const args of ["", "other", "gateway worker"]) expect(play(script, args, "")).toMatchObject({ code: 2, out: "", err: `usage: ${script} <gateway | worker>\n` });
});

// preflight.sh, on a host where everything is right unless a test changes it.
const GIB = 1024 ** 3;
const CPU = "flags\t\t: fpu avx avx2\n";
const good = (o: Record<string, string> = {}) => `
proc="$at/proc" boot="$at/boot" network="$at/network" storage="$at/storage.cfg"
dpkg() { [ "$1 $3" = "--compare-versions ge" ] && [ "$(printf '%s\\n' "$2" "$4" | sort -V | head -n 1)" = "$4" ]; }
pveversion() { echo "pve-manager/${o.pve ?? "9.1.4"}/abcdef (running kernel: 6.17.2-1-pve)"; }
dpkg-query() { echo "${o.qemu ?? "11.1.3-7"}"; }
qm() { case "$1" in
  list) ${o.list ?? ":"}; printf '%s\\n' '      VMID NAME                 STATUS     MEM(MiB)   BOOTDISK(GiB) PID' '       100 one                  ${o.state ?? "running"}    4096              32.00 41' '       102 two                  stopped    4096              32.00 0' ${o.more ?? ""} ;;
  status) cat > /dev/null; printf '%s\\n' 'qmpstatus: running' 'running-qemu: ${o.running ?? "11.1.3"}' ;;
esac; }
readlink() { case "$1" in "$proc/41/exe") echo "${o.exe ?? "/usr/bin/qemu-system-x86_64"}" ;; "$proc/42/exe") echo 'x (deleted)' ;; esac; }
uname() { echo ${o.kernel ?? "6.17.2-1-pve"}; }
ifquery() { [ "$*" = "--check -a" ] || return 2; ${o.drift ? `cat "$at/drift"; ${o.drift}` : "echo 'iface x 192.0.2.1'"}; }
ip() { cat > /dev/null; case "$*" in "-6 -o addr show dev nic0" | "-6 -o addr show dev ") cat "$at/nic0" ;; "-6 -o addr show dev nic1") cat "$at/nic1" ;; *) return 1 ;; esac; ${o.ip ?? ":"}; }
pve-firewall() { ${o.firewall ?? "echo 'Status: enabled/running'"}; }
lvs() { [ "\${!#}" = pve/data ] && echo "  ${o.pool ?? `${400 * GIB} 50.00 ${4 * GIB} 3.00 65536`}"; }
`;
// VZ is the storage's folder, which READY puts into the test's own.
const SNIPPETS = `dir: ${VALUES.SNIPPETS}\n\tpath VZ\n\tcontent iso,snippets\n`, HOOK = "vz/snippets/sandbox-start-check.sh";
const READY = `sed -i "s|path VZ|path $at/vz|" "$at/storage.cfg"; chmod 755 "$at"/vz/snippets/*.sh 2> /dev/null || true`;
const HOST_FILES = {
  "proc/cpuinfo": CPU, "proc/meminfo": `MemTotal:       99999999 kB\nMemAvailable:   ${18 * 1024 ** 2} kB\n`,
  "boot/vmlinuz-6.8.12-9-pve": "", "boot/vmlinuz-6.17.2-1-pve": "", "network/interfaces": "",
  "storage.cfg": `dir: local\n\tpath /var/lib/vz\n\nlvmthin: other\n\tthinpool x\n\tvgname y\n\nlvmthin: ${VALUES.STORAGE}\n\tthinpool data\n\tvgname pve\n\tcontent images\n\n${SNIPPETS}\nlvm: last\n\tvgname z\n`,
};
const CHECKS = 11;
const stops = (run: { out: string }) => rows(run.out).filter((l) => l.startsWith("STOP "));
function preflight(o: Record<string, string> = {}, files: Record<string, string> = {}, values = VALUES) {
  const run = play("preflight.sh", "", good(o), { ...HOST_FILES, ...files }, values);
  expect(run.err).toBe("");
  expect(rows(run.out)).toHaveLength(CHECKS);
  for (const line of rows(run.out)) expect(line).toMatch(/^(OK|STOP) \S/);
  expect(run.code).toBe(stops(run).length === 0 ? 0 : 1);
  return run;
}
test("preflight is content with a good host and names nothing of it", () => {
  const run = preflight();
  expect(stops(run)).toEqual([]);
  quiet(run.out);
});
const OLD_CARD = { ...VALUES, NIC_MODEL: "e1000e" };
test.each([
  ["Proxmox VE 8", { pve: "8.4.16" }, {}, "Proxmox VE"],
  ["the first incomplete QEMU fix", { qemu: "11.1.3-5" }, {}, "pve-qemu-kvm"],
  ["a guest on an older QEMU", { running: "10.1.2" }, {}, "100"],
  ["a paused guest on an older QEMU", { running: "10.1.2", state: "paused" }, {}, "100"],
  ["a guest whose QEMU cannot be read", { running: "" }, {}, "100"],
  ["a guest on a replaced build of the same QEMU version", { exe: "/usr/bin/qemu-system-x86_64 (deleted)" }, {}, "100"],
  ["a guest whose program cannot be read", { exe: "" }, {}, "100"],
  ["a list of guests that cannot be read", { list: "return 1" }, {}, "guests"],
  ["the second of two guests", { more: "'       103 three                running    4096              32.00 42'" }, {}, ": 103"],
  ["a newer kernel that waits for a reboot", {}, { "boot/vmlinuz-6.17.10-1-pve": "" }, "kernel"],
  ["a processor without AVX2", {}, { "proc/cpuinfo": "flags\t\t: fpu avx\n" }, "AVX2"],
  ["a staged network change", {}, { "network/interfaces.new": "" }, "interfaces.new"],
  ["network drift", { drift: "return 1" }, { drift: "iface x 192.0.2.1\n" }, "network"],
  ["a firewall that is off", { firewall: "echo 'Status: disabled/running'" }, {}, "firewall"],
  ["a firewall with changes to come", { firewall: "echo 'Status: enabled/running (pending changes)'" }, {}, "firewall"],
  ["a firewall that warns", { firewall: "echo 'errors in rule' >&2; echo 'Status: enabled/running'" }, {}, "firewall"],
  ["a pool that would fill", { pool: `${400 * GIB} 67.00 ${4 * GIB} 3.00 65536` }, {}, "data 81.5 percent"],
  ["a pool whose metadata would fill", { pool: `${400 * GIB} 50.00 ${4 * GIB} 80.00 65536` }, {}, "metadata 81.4 percent"],
  ["a pool that cannot be read", { pool: "" }, {}, "pool"],
  ["another kind of storage", {}, { "storage.cfg": `dir: ${VALUES.STORAGE}\n\tpath /x\n\n${SNIPPETS}` }, "pool"],
  ["a storage that takes no snippets", {}, { "storage.cfg": HOST_FILES["storage.cfg"].replace("iso,snippets", "iso,vztmpl") }, "snippets"],
  ["a storage for snippets that is not there", {}, { "storage.cfg": HOST_FILES["storage.cfg"].replace(`dir: ${VALUES.SNIPPETS}`, "dir: other") }, "snippets"],
  ["too little memory", {}, { "proc/meminfo": `MemFree: ${20 * 1024 ** 2} kB\nMemAvailable: ${16 * 1024 ** 2} kB\n` }, "memory"],
  ["memory that cannot be read", {}, { "proc/meminfo": "" }, "memory"],
])("preflight stops at %s", (_what, o, files, said) => {
  const stopped = stops(preflight(o, files));
  expect(stopped).toHaveLength(1);
  expect(stopped[0]).toContain(said);
});
// ifquery's own columns. A card that is set to nothing took an address from a router, which fails the card as well.
const state = (what: string, how: string, tab = "") => `${tab}${tab ? what.padEnd(55) : what.padEnd(65)} ${`[${how}]`.padStart(tab ? 10 : 8)}\n`;
const card = (name: string, how: string, ...addresses: string[]) => `auto ${name}\n${state(`iface ${name} inet manual`, how)}${addresses.map((a) => state(`address ${a}`, "fail", "\t")).join("")}\n`;
const FINE = `auto lo\n${state("iface lo inet loopback", "pass")}\nauto br0\n${state("iface br0 inet static", "pass")}${state("bridge-ports nic0", "pass", "\t")}${state("bridge-ageing 10", "", "\t")}\tmtu 1500\n${state("address 192.0.2.2/24", "pass", "\t")}\n`;
const held = (address: string, flags: string) => `2: nic0    inet6 ${address} scope global ${flags} \\       valid_lft 86000sec preferred_lft 14000sec\n`;
const A = "2001:db8::5/64", B = "2001:db8:1::5/64";
const ROUTED = { drift: FINE + card("nic0", "fail", A), nic0: held(A, "dynamic mngtmpaddr noprefixroute") + held("fe80::5/64", "proto kernel_ll"), nic1: held(B, "dynamic") };
const WITH_CARD = { ...VALUES, ROUTER_CARD: "nic0" };
const NAMED = held(A, "dynamic mngtmpaddr proto kernel_ra"), DRIFT = "STOP the network is not what its files say";
test("an address whose maker is named needs no card in host.env", () => expect(stops(preflight({ drift: "return 1" }, { ...ROUTED, nic0: NAMED }))).toEqual([]));
test.each([["no card", ""], ["another card", "nic1"], ["a card whose name begins the same", "nic"]])("an address that nobody can tell the maker of stops when host.env names %s, and the reason names the key", (_what, ROUTER_CARD) =>
  expect(stops(preflight({ drift: "return 1" }, ROUTED, { ...VALUES, ROUTER_CARD }))).toEqual([`${DRIFT}: ip does not say who made an address, see ROUTER_CARD in host.env`]));
test("the card in host.env does not speak for another one", () =>
  expect(stops(preflight({ drift: "return 1" }, { ...ROUTED, drift: card("nic0", "fail", A) + card("nic1", "fail", B) + FINE }, WITH_CARD))).toHaveLength(1));
test.each([
  ["an address on the card that host.env names, although nothing says who made it", {}],
  ["an address whose maker is named", { nic0: held(A, "dynamic mngtmpaddr proto kernel_ra") }],
  ["two of them on one card", { drift: card("nic0", "fail", A, B) + FINE, nic0: held(A, "dynamic") + held(B, "temporary dynamic") }],
  ["one on each of two cards", { drift: card("nic0", "fail", A) + card("nic1", "fail", B) + FINE, nic1: held(B, "dynamic proto kernel_ra") }],
])("preflight takes %s for no drift", (_what, files) => {
  const run = preflight({ drift: "return 1" }, { ...ROUTED, ...files }, WITH_CARD);
  expect(stops(run)).toEqual([]);
  expect(run.out).not.toMatch(/2001:db8|nic0/);
});
test.each<[string, Record<string, string>, Record<string, string>?]>([
  ["an address that somebody set by hand", { nic0: held(A, "noprefixroute") }],
  ["an address that is only marked mngtmpaddr", { nic0: held(A, "mngtmpaddr") }],
  ["an address that is only marked mngtmpaddr, and whose maker is named", { nic0: held(A, "mngtmpaddr proto kernel_ra") }],
  ["an address with a lifetime from another maker", { nic0: held(A, "dynamic proto 4") }],
  ["an address with a lifetime from another maker, named first", { nic0: held(A, "proto kernel_ll dynamic") }],
  ["a second address that somebody set by hand", { drift: card("nic0", "fail", A, B), nic0: held(A, "dynamic") + held(B, "") }],
  ["an address that the card does not have", { nic0: held("2001:db8::55/64", "dynamic") }],
  ["the same address with another prefix", { nic0: held("2001:db8::5/128", "dynamic") }],
  ["an address of another card", { nic0: "", nic1: held(A, "dynamic") }],
  ["an IPv4 address", { drift: card("nic0", "fail", "192.0.2.7/24"), nic0: held("192.0.2.7/24", "dynamic") }],
  ["another setting of the same card", { drift: ROUTED.drift.trimEnd() + `\n${state("mtu 9000", "fail", "\t")}` }],
  ["another failing card", { drift: ROUTED.drift + `auto br1\n${state("iface br1 inet static", "fail")}${state("bridge-ports nic1", "fail", "\t")}` }],
  ["a card that is not there, last", { drift: ROUTED.drift + card("nic1", "fail") }],
  ["a card that is not there, first", { drift: card("nic1", "fail") + ROUTED.drift }],
  ["a card that is set to an address", { drift: ROUTED.drift.replace("nic0 inet manual", "nic0 inet static") }],
  ["a failing card with a remark", { drift: ROUTED.drift.replace("nic0 inet manual", "nic0 inet manual (down)") }],
  ["an address below a card that passes", { drift: card("nic0", "pass", A) }],
  ["an error beside it", { drift: `error: /x/interfaces: line3: iface br0: bad\n${ROUTED.drift}` }],
  ["an error beside it on stderr", {}, { drift: "echo 'error: /x/interfaces: line3: iface br0: bad' >&2; return 1" }],
  ["a word for a state that is not known", { drift: ROUTED.drift + state("iface br1 inet static", "changed") }],
  ["a failure that is not at the end of its line", { drift: `${ROUTED.drift}\tmtu 9000 [fail] (1500)\n` }],
  ["output in another form", { drift: `[{ "name": "nic0", "status": "fail", "address": "${A}" }]\n` }],
  ["no output", { drift: "" }],
  ["output without a failure", { drift: FINE }],
  ["a check that was cut off", {}, { drift: "return 137" }],
  ["addresses that cannot be read", {}, { drift: "return 1", ip: "return 1" }],
])("preflight calls it drift with %s", (_what, files, o = { drift: "return 1" }) => {
  // With the card named, so that each case fails for its own reason.
  expect(stops(preflight(o, { ...ROUTED, ...files }, WITH_CARD))).toEqual([DRIFT]);
});
test("with the other card the two version checks do not stop, but a guest on an older QEMU does", () => {
  const files = { "boot/vmlinuz-6.8.12-40-pve": "" }, old = { pve: "8.4.16", qemu: "9.2.0-8", running: "9.2.0" };
  expect(stops(preflight(old, files, OLD_CARD))).toEqual([]);
  expect(stops(preflight({ ...old, running: "9.0.2" }, files, OLD_CARD))).toHaveLength(1);
});
test.each([["6.8.12-33-pve", 0], ["6.8.12-32-pve", 1]])("when %s is the newest kernel and runs, %p check stops", (kernel, count) => {
  const { "boot/vmlinuz-6.17.2-1-pve": _, ...files } = HOST_FILES;
  const run = play("preflight.sh", "", good({ kernel }), { ...files, [`boot/vmlinuz-${kernel}`]: "" });
  expect(stops(run)).toHaveLength(count);
});
// The way it is sent to the host. No stand-ins, so on this machine it has to say no.
test("preflight also runs from stdin, and stops where there is no Proxmox", () => {
  const run = bash(["-s"], FILES["preflight.sh"]);
  expect(rows(run.out)).toHaveLength(CHECKS);
  expect(run.code).toBe(1);
});

// net-up.sh and net-down.sh
const NET = `
net="$at/net" ipv4="$at/ipv4" ipv6="$at/ipv6" stanza="$at/interfaces.d/sandbox" rules="$at/nftables.d/sandbox-host.nft"
${log("systemd-run", "ifup", "ifdown", "nft", "ip")}
up() {
  mkdir -p "$net/$SBX_BRIDGE/brif" "$net/$SBX_BRIDGE/bridge" "$ipv4/$SBX_BRIDGE" "$ipv6/$SBX_BRIDGE"
  echo 1 > "$ipv6/$SBX_BRIDGE/disable_ipv6"; echo 8 > "$ipv4/$SBX_BRIDGE/arp_ignore"; echo 0 > "$net/$SBX_BRIDGE/bridge/ageing_time"
}
eval "$(declare -f up | sed '1s/up/all_up/')"
ifup() { echo "ifup $*" >> "$at/calls"; [ "$1" = -s ] || up; }
ifdown() { echo "ifdown $*" >> "$at/calls"; rm -rf "$net/$1"; }
`;
const NET_FILES = { "interfaces.d/other": "x", "nftables.d/other": "x", "net/x": "" };
const BRIDGE = VALUES.SBX_BRIDGE;
test("net-up arms its undo first, checks both files and brings up only the new bridge", () => {
  const run = play("net-up.sh", "", NET, NET_FILES);
  expect(run).toMatchObject({ code: 0, err: "" });
  quiet(run.out);
  expect(run.calls).toEqual([
    `systemd-run --collect --on-active=300 --timer-property=AccuracySec=1s --unit=sandbox-net-undo /bin/bash HERE/net-down.sh`,
    `nft -c -f HERE/nftables.d/sandbox-host.nft`,
    `ifup -s ${BRIDGE}`,
    `ifup ${BRIDGE}`,
    "nft list table inet sandbox_host",
    "nft list table arp sandbox_host",
    `ip -o address show dev ${BRIDGE}`,
  ]);
  expect(run.text("nftables.d/sandbox-host.nft")).toBe(FILES["sandbox-host.nft"]!);
  expect(rows(run.text("interfaces.d/sandbox"))).toEqual([`auto ${BRIDGE}`, `iface ${BRIDGE} inet manual`, "bridge-ports none", "bridge-stp off", "bridge-fd 0", "bridge-ageing 0",
    "pre-up /usr/sbin/nft -f /etc/nftables.d/sandbox-host.nft", `post-up /sbin/sysctl -q -w net.ipv6.conf.${BRIDGE}.disable_ipv6=1`,
    `post-up /sbin/sysctl -q -w net.ipv4.conf.${BRIDGE}.arp_ignore=8`]);
});
test.each([
  ["the bridge is there already", `mkdir -p "$net/$SBX_BRIDGE"`],
  ["its files are there already", `mkdir -p "$at/interfaces.d"; echo x > "$stanza"`],
])("net-up touches nothing when %s", (_what, setup) => {
  const run = play("net-up.sh", "", NET + setup, NET_FILES);
  expect(run).toMatchObject({ code: 1, out: "", calls: [] });
  expect(run.has("nftables.d/sandbox-host.nft")).toBe(false);
});
test("net-up writes nothing when the undo cannot be armed", () => {
  const run = play("net-up.sh", "", `${NET}systemd-run() { return 1; }`, NET_FILES);
  expect(run).toMatchObject({ code: 1, out: "", calls: [] });
  expect(run.has("interfaces.d/sandbox")).toBe(false);
});
test.each([
  ["nft cannot read the rules", "nft() { return 1; }"],
  ["ifup cannot read the bridge", `ifup() { echo "ifup $*" >> "$at/calls"; [ "$1" != -s ]; }`],
])("net-up does not bring the bridge up when %s", (_what, setup) => {
  const run = play("net-up.sh", "", NET + setup, NET_FILES);
  expect(run).toMatchObject({ code: 1, out: "" });
  expect(run.calls).not.toContain(`ifup ${BRIDGE}`);
});
test("net-up says so when the bridge does not come up", () => {
  const run = play("net-up.sh", "", `${NET}ifup() { [ "$1" = -s ]; }`, NET_FILES);
  expect(run).toMatchObject({ code: 1, out: "", err: expect.stringContaining("did not come up") });
});
test.each([
  ["the rules are not loaded", `nft() { [ "$1" = -c ]; }`],
  ["the rules on ARP are not loaded", `nft() { [ "$3" != arp ]; }`],
  ["the bridge has an address", `ip() { echo '3: x inet 192.0.2.1/24'; }`],
  ["the addresses cannot be read", "ip() { return 1; }"],
  ["IPv6 is still on", `up() { all_up; echo 0 > "$ipv6/$SBX_BRIDGE/disable_ipv6"; }`],
  ["the host would answer ARP", `up() { all_up; echo 0 > "$ipv4/$SBX_BRIDGE/arp_ignore"; }`],
  ["it still learns who sends", `up() { all_up; echo 30000 > "$net/$SBX_BRIDGE/bridge/ageing_time"; }`],
])("net-up reports a bridge that came up although %s", (_what, setup) => {
  expect(play("net-up.sh", "", NET + setup, NET_FILES)).toMatchObject({ code: 1, out: "" });
});
const TABLES_GO = ["inet", "arp"].flatMap((family) => [`nft list table ${family} sandbox_host`, `nft delete table ${family} sandbox_host`]);
const UP = { ...NET_FILES, "interfaces.d/sandbox": `iface ${BRIDGE} inet manual\n`, "nftables.d/sandbox-host.nft": "x", [`net/${BRIDGE}/address`]: "" };
test("net-down takes away the bridge, then its files and the table, and nothing else", () => {
  const run = play("net-down.sh", "", NET, UP);
  expect(run).toMatchObject({ code: 0, err: "" });
  quiet(run.out);
  expect(run.calls).toEqual([`ifdown ${BRIDGE}`, ...TABLES_GO]);
  expect(run.has("interfaces.d/sandbox") || run.has("nftables.d/sandbox-host.nft") || run.has(`net/${BRIDGE}`)).toBe(false);
  expect(run.has("interfaces.d/other") && run.has("nftables.d/other")).toBe(true);
});
test.each([
  ["a machine is still attached", { [`net/${BRIDGE}/brif/tap902i0`]: "" }, ""],
  ["the bridge does not go away", {}, "ifdown() { :; }"],
])("net-down leaves the rules in place when %s", (_what, files, setup) => {
  const run = play("net-down.sh", "", NET + setup, { ...UP, ...files });
  expect(run).toMatchObject({ code: 1, out: "", calls: [] });
  expect(run.has("nftables.d/sandbox-host.nft") && run.has("interfaces.d/sandbox")).toBe(true);
});
test.each([
  ["with nothing attached", {}],
  ["with a machine attached", { [`net/${BRIDGE}/brif/fwpr902p0`]: "" }],
])("net-down leaves a bridge without its file alone, %s, and the rules too", (_what, more) => {
  const { "interfaces.d/sandbox": _, ...files } = UP;
  const run = play("net-down.sh", "", NET, { ...files, "nftables.d/sandbox-host.nft": FILES["sandbox-host.nft"]!, ...more });
  expect(run).toMatchObject({ code: 1, out: "", calls: [] });
  expect(run.has(`net/${BRIDGE}/address`) && run.has("nftables.d/sandbox-host.nft")).toBe(true);
});
test("net-down goes by the bridge that was made, also from a folder that names another one", () => {
  const other = { ...VALUES, SBX_BRIDGE: "vmbr8" };
  expect(play("net-down.sh", "", NET, UP, other)).toMatchObject({ code: 0, calls: [`ifdown ${BRIDGE}`, ...TABLES_GO] });
  const run = play("net-down.sh", "", NET, { ...UP, [`net/${BRIDGE}/brif/fwpr902p0`]: "" }, other);
  expect(run).toMatchObject({ code: 1, out: "", calls: [] });
  expect(run.has("nftables.d/sandbox-host.nft")).toBe(true);
});
test.each([
  ["with nothing attached", {}],
  ["with a machine attached", { [`net/${BRIDGE}/brif/fwpr902p0`]: "" }],
])("net-down takes the name from the rules when the bridge's file is gone and the folder names another one, %s", (_what, more) => {
  const { "interfaces.d/sandbox": _, ...files } = UP;
  const run = play("net-down.sh", "", NET, { ...files, "nftables.d/sandbox-host.nft": FILES["sandbox-host.nft"]!, ...more }, { ...VALUES, SBX_BRIDGE: "vmbr8" });
  expect(run).toMatchObject({ code: 1, out: "", calls: [] });
  expect(run.err).toContain(Object.keys(more).length > 0 ? "still attached" : "without its file");
  expect(run.has(`net/${BRIDGE}/address`) && run.has("nftables.d/sandbox-host.nft")).toBe(true);
});
const NO_TABLE = `nft() { echo "nft $*" >> "$at/calls"; return 1; }`;
test.each([
  ["a rules file that names no bridge", NO_TABLE, { "nftables.d/sandbox-host.nft": "x" }],
  ["a rules file that names two", NO_TABLE, { "nftables.d/sandbox-host.nft": FILES["sandbox-host.nft"]! + FILES["sandbox-host.nft"]!.replaceAll(BRIDGE!, "vmbr8") }],
  ["loaded rules and no file", "", {}],
  ["loaded rules on ARP and no file", `nft() { echo "nft $*" >> "$at/calls"; [ "$3" = arp ]; }`, {}],
])("net-down leaves %s alone, because it cannot tell which bridge they are for", (_what, setup, files) => {
  const run = play("net-down.sh", "", NET + setup, { ...NET_FILES, ...files });
  expect(run).toMatchObject({ code: 1, out: "", err: expect.stringContaining("which bridge") });
  expect(run.calls.filter((c) => c.startsWith("nft delete"))).toEqual([]);
  expect(run.has("nftables.d/sandbox-host.nft")).toBe("nftables.d/sandbox-host.nft" in files);
});
test("net-down goes by the folder's name when no file and no rules are left", () => {
  const run = play("net-down.sh", "", NET + NO_TABLE, { ...NET_FILES, [`net/${BRIDGE}/address`]: "" });
  expect(run).toMatchObject({ code: 1, out: "", err: expect.stringContaining("without its file") });
  expect(play("net-down.sh", "", NET + NO_TABLE, NET_FILES)).toMatchObject({ code: 0, err: "" });
});
test("net-down clears what a stopped net-up left when there is no bridge", () => {
  const run = play("net-down.sh", "", NET, { "nftables.d/sandbox-host.nft": FILES["sandbox-host.nft"]! });
  expect(run.code).toBe(0);
  expect(run.has("nftables.d/sandbox-host.nft")).toBe(false);
});

// vm-build.sh and vm-finish.sh. The image is a small file whose hash the test puts in pins.env.
const IMAGE = "an image";
// The host's rule as nft 1.0.9 lists it with -s and -y: with tabs, an empty line and the names in an order of its own.
const listed = (rules: string) => rules.split("\n").slice(4).join("\n").replaceAll("    ", "\t").replace("\tchain forward", "\n\tchain forward")
  .replace(/\{ (".*") \}/g, (_, names: string) => `{ ${names.split(", ").reverse().join(", ")} }`);
const NFT = FILES["sandbox-host.nft"]!;
const HOST_RULE = { table: listed(NFT), "nftables.d/sandbox-host.nft": NFT };
// A command that hangs is one that $hangs names, by its name alone or with the end of its arguments.
const LOADED = `hangs=""; timeout() {
  [ "$1" != -k ] || shift 2; shift; echo "$1" >> "$at/bounded"
  [ -z "$hangs" ] || [[ "$1" != $hangs && "$*" != $hangs ]] || { echo hung >> "$at/hung"; return 124; }
  "$@"
}
mailed="$at/mailed" rules="$at/nftables.d/sandbox-host.nft"
nft() { case "$*" in "-s -y list table inet sandbox_host" | "-s -y list table arp sandbox_host") sed -n "/^table $5 /,/^}/p" "$at/table" ;; *) return 1 ;; esac; }`;
// What else has to be true of the host: the bridge as net-up.sh made it, and a firewall that sees what passes a bridge.
const BRIDGED = `host_firewall="$at/host.fw" bridge_nf="$at/nf" net="$at/net" ipv4="$at/ipv4" ipv6="$at/ipv6"
ip() { [ "$*" = "-o address show dev ${VALUES.SBX_BRIDGE}" ]; }
for tables in iptables ip6tables ebtables; do eval "$tables-save() { cat '$at/saved/$tables'; }"; done`;
// Another program's rule may stand behind Proxmox's own, and in another table.
const SAVED = "# made\n*raw\n:PREROUTING ACCEPT [0:0]\n-A PREROUTING -j ACCEPT\nCOMMIT\n*mangle\n:FORWARD ACCEPT [0:0]\n-A FORWARD -j ACCEPT\nCOMMIT\n*filter\n:FORWARD ACCEPT [5:300]\n:PVEFW-FORWARD - [0:0]\n"
  + "-A INPUT -j PVEFW-INPUT\n-A FORWARD -j PVEFW-FORWARD\n-A FORWARD -i other0 -j ACCEPT\n-A PVEFW-FORWARD -j ACCEPT\nCOMMIT\n";
const JUMP = "-A FORWARD -j PVEFW-FORWARD\n";
const ports = (...names: string[]) => Object.fromEntries(names.map((name) => [`net/${BRIDGE}/brif/${name}`, ""]));
const BRIDGED_FILES = {
  "firewall/cluster.fw": "[OPTIONS]\n\nenable: 1\n", "host.fw": "[OPTIONS]\n\nlog_level_in: info\n", "nf/bridge-nf-call-iptables": "1\n", "nf/bridge-nf-call-ip6tables": "1\n",
  "saved/iptables": SAVED, "saved/ip6tables": SAVED, "saved/ebtables": SAVED,
  ...ports(`fwpr${VALUES.WORKER_ID}p0`, `fwpr${VALUES.GATEWAY_ID}p1`), [`ipv6/${BRIDGE}/disable_ipv6`]: "1\n", [`ipv4/${BRIDGE}/arp_ignore`]: "8\n", [`net/${BRIDGE}/bridge/ageing_time`]: "0\n",
};
const NOT_SEEN: [string, string, Record<string, string>][] = [
  ["the firewall is handed to another program", "", { "host.fw": "[OPTIONS]\n\nnftables: 1\n" }],
  ["the rules on hardware addresses are off", "", { "firewall/cluster.fw": "[OPTIONS]\n\nebtables: 0\nenable: 1\n" }],
  ["the firewall's options hold a value nobody knows", "", { "host.fw": "  NFTables :  yes\n" }],
  ["the firewall's options cannot be read", 'rm "$firewall/cluster.fw"', {}],
  ["the kernel shows no rule what passes a bridge", "", { "nf/bridge-nf-call-iptables": "0\n" }],
  ["the kernel shows no rule what passes a bridge with IPv6", "", { "nf/bridge-nf-call-ip6tables": "0\n" }],
  ["the kernel does not say whether it shows it", 'rm -r "$bridge_nf"', {}],
  ...["iptables", "ip6tables", "ebtables"].flatMap((tables): [string, string, Record<string, string>][] => [
    [`another program's rule in ${tables} stands in front of Proxmox's own`, "", { [`saved/${tables}`]: SAVED.replace(JUMP, `-A FORWARD -i br0 -j ACCEPT\n${JUMP}`) }],
    [`Proxmox's own rule in ${tables} is gone`, "", { [`saved/${tables}`]: SAVED.replace(JUMP, "") }],
    [`${tables} cannot be read`, `${tables}-save() { return 1; }`, {}],
  ]),
];
const NOT_CLOSED: [string, string, Record<string, string>][] = [
  ["another machine is on the sandbox bridge", "", ports("tap100i0")],
  ["the host's network card is on the sandbox bridge", "", ports("eno1")],
  ["a card of the worker is on the sandbox bridge without the firewall", "", ports(`tap${VALUES.WORKER_ID}i0`)],
  ["the sandbox bridge is gone", 'rm -r "$net"', {}],
  ["the sandbox bridge has an address", "ip() { echo '3: x inet 192.0.2.1/24'; }", {}],
  ["the addresses of the sandbox bridge cannot be read", "ip() { return 1; }", {}],
  ["the sandbox bridge has IPv6", "", { [`ipv6/${BRIDGE}/disable_ipv6`]: "0\n" }],
  ["the host answers ARP on the sandbox bridge", "", { [`ipv4/${BRIDGE}/arp_ignore`]: "0\n" }],
  ["the sandbox bridge learns who sends", "", { [`net/${BRIDGE}/bridge/ageing_time`]: "30000\n" }],
];
// One name or line changed at a time. The rules of an older render are whole, and name machines that are gone.
const older = (name: string, value: string) => renderAll({ ...VALUES, [name]: value })["sandbox-host.nft"]!;
// By place, because both tables hold the same line.
const swapped = (found: RegExpMatchArray, to: string) => ({ ...HOST_RULE, table: listed(NFT.slice(0, found.index) + to + NFT.slice(found.index! + found[0].length)) });
const WRONG_RULE: [string, Record<string, string>][] = [
  ...Object.entries({ WORKER_ID: "903", GATEWAY_ID: "904", SBX_BRIDGE: "vmbr8" }).map(([name, value]): [string, Record<string, string>] =>
    [`the host's rule is of a render with another ${name}`, { table: listed(older(name, value)), "nftables.d/sandbox-host.nft": older(name, value) }]),
  ...[...NFT.matchAll(/"[^"]+"(?=[, ]+["}])/g)].map((name, i): [string, Record<string, string>] => [`name ${i + 1} of the loaded rules, ${name[0]}, is another one`, swapped(name, '"other0"')]),
  ...[...NFT.matchAll(/\S.* drop$/gm)].map((line, i): [string, Record<string, string>] => [`the loaded tables have lost rule ${i + 1}`, swapped(line, "")]),
  ...[...NFT.matchAll(/drop$/gm)].map((line, i): [string, Record<string, string>] => [`rule ${i + 1} of the loaded tables accepts`, swapped(line, "accept")]),
  ["the table on ARP is gone", { ...HOST_RULE, table: listed(NFT).replace(/^table arp [^]*/m, "") }],
  ...([
    ["an accept in front", ["priority -300; policy accept;", "priority -300; policy accept;\n        accept"]],
    ["an accept at the end", ["counter drop\n    }\n}", "counter drop\n        accept\n    }\n}"]],
    ["another chain", ["    chain forward {", "    chain other {\n    }\n    chain forward {"]],
    ["another hook", ["hook input", "hook output"]],
    ["another priority", ["priority -300", "priority 0"]],
    ["a priority as a word", ["priority -300", "priority raw"]],
    ["one name too many", [`{ "${VALUES.SBX_BRIDGE}"`, `{ "lo", "${VALUES.SBX_BRIDGE}"`]],
    ["a table that sleeps", ["    chain input {", "    flags dormant\n    chain input {"]],
  ] as [string, [string, string]][]).map(([what, [from, to]]): [string, Record<string, string>] => [`the loaded table has ${what}`, { ...HOST_RULE, table: listed(NFT.replace(from, to)) }]),
  ["the file the host loads the rule from is an older one", { ...HOST_RULE, "nftables.d/sandbox-host.nft": older("WORKER_ID", "903") }],
];
test("there is a wrong rule for each of the seven names in both tables, two for each of the ten lines and thirteen more, and none is the right one", () => {
  expect(WRONG_RULE).toHaveLength(47);
  for (const [, files] of WRONG_RULE) expect(files).not.toEqual(HOST_RULE);
});
// The real nft in a network namespace of its own, which the kernel drops with the last process in it.
test.skipIf(process.platform !== "linux" || Bun.which("nft") === null || Bun.which("unshare") === null || process.getuid!() !== 0)("the check knows the rule as nft itself lists it, and nothing else", () => {
  const at = folder(renderAll(VALUES));
  const check = `. '${at}/host-watch.sh'; rules='${at}/sandbox-host.nft'; nft -f "$rules" || exit 9`;
  const run = (more: string) => Bun.spawnSync(["unshare", "-n", "bash", "-c", `${check}; ${more}; table_loaded`]).exitCode;
  expect(run(":")).toBe(0);
  for (const change of ["insert rule inet sandbox_host input accept", "add rule inet sandbox_host forward accept", "add chain inet sandbox_host other", "flush chain inet sandbox_host forward", "delete table inet sandbox_host",
    "insert rule arp sandbox_host input accept", "flush chain arp sandbox_host input", "delete table arp sandbox_host"])
    expect([change, run(`nft ${change} || exit 9`)]).toEqual([change, 1]);
});
const USER = `${VALUES.RUNNER_USER}@pve`, TOKEN = `${USER}!${VALUES.RUNNER_TOKEN_NAME}`;
// Real packets: a machine and its neighbor on a firewall bridge, and a third behind another card of the host. The host
// would route between the two sides, because the machine knows the bridge's own hardware address and the host the way.
const canRoute = process.platform === "linux" && ["nft", "unshare", "ip", "ping"].every((name) => Bun.which(name) !== null) && process.getuid!() === 0 && existsSync("/proc/sys/net/bridge/bridge-nf-call-iptables");
test.skipIf(!canRoute)("the host's rule lets a firewall bridge's own traffic pass and routes nothing from it or to it", () => {
  const at = folder(renderAll(VALUES)), fwbr = `fwbr${VALUES.WORKER_ID}i0`;
  writeFileSync(join(at, "trial.sh"), `set -e
mount -t tmpfs none /run; mkdir /run/netns
for n in machine near far; do ip netns add $n; ip link add v$n type veth peer name e netns $n; ip -n $n link set e up; ip link set v$n up; done
ip link add ${fwbr} type bridge; ip link set ${fwbr} up; ip link set vmachine master ${fwbr}; ip link set vnear master ${fwbr}
ip -n machine addr add 192.0.2.1/24 dev e; ip -n near addr add 192.0.2.2/24 dev e; ip -n far addr add 198.51.100.2/24 dev e; ip addr add 198.51.100.1/24 dev vfar
sysctl -qw net.ipv4.ip_forward=1 net.ipv4.conf.all.rp_filter=0 net.ipv4.conf.${fwbr}.rp_filter=0 net.bridge.bridge-nf-call-iptables=1
# address <card> [-n <namespace>]
address() { local card=$1; shift; ip "$@" -o link show "$card" | sed 's/.*ether \\([0-9a-f:]*\\).*/\\1/'; }
ip -n machine route add 198.51.100.0/24 via 192.0.2.9; ip -n machine neigh add 192.0.2.9 lladdr "$(address ${fwbr})" dev e
ip -n far route add 192.0.2.0/24 via 198.51.100.1; ip route add 192.0.2.0/24 dev ${fwbr}; ip neigh add 192.0.2.1 lladdr "$(address e -n machine)" dev ${fwbr}
for n in machine far; do ip netns exec $n nft 'add table ip t; add chain ip t c { type filter hook input priority 0; }; add rule ip t c icmp type echo-request counter'; done
# try <from> <to> <address>: whether the packet arrived, whatever became of the answer
try() {
  local before after
  before=$(ip netns exec "$2" nft list table ip t | grep -o 'packets [0-9]*'); ip netns exec "$1" ping -c 1 -W 0.2 "$3" > /dev/null || true
  after=$(ip netns exec "$2" nft list table ip t | grep -o 'packets [0-9]*'); [ "$before" = "$after" ] && echo "$1 to $2: dropped" || echo "$1 to $2: arrived"
}
look() { try machine far 198.51.100.2; try far machine 192.0.2.1; ip netns exec machine ping -c 1 -W 1 192.0.2.2 > /dev/null && echo "on the bridge: arrived" || echo "on the bridge: dropped"; }
for i in {1..50}; do ! ip netns exec machine ping -c 1 -W 0.1 192.0.2.2 > /dev/null || break; done   # the bridge needs a moment
look; nft -f "$1"; look
`);
  const run = Bun.spawnSync(["unshare", "-n", "-m", "bash", join(at, "trial.sh"), join(at, "sandbox-host.nft")]);
  expect(run.stderr.toString()).toBe("");
  const lines = (what: string) => [`machine to far: ${what}`, `far to machine: ${what}`, "on the bridge: arrived"];
  expect(rows(run.stdout.toString())).toEqual([...lines("arrived"), ...lines("dropped")]);
});
// Frames that no filter of Proxmox sees, from a worker that makes up its senders. The bridges and pairs are put together as
// Proxmox's code does it, with a pair in place of each machine's card. The last three kinds go to an address that a bridge never
// passes on and hands to the host as if they had come in over the card itself.
const FORGE = `import socket, struct, sys
kind, count = sys.argv[1], int(sys.argv[2])
s = socket.socket(socket.AF_PACKET, socket.SOCK_RAW); s.bind(("e", 0))
host = socket.inet_aton("192.0.2.100")
def sum16(b):
    t = sum(struct.unpack("!%dH" % (len(b) // 2), b)); t = (t >> 16) + (t & 0xffff); return ~(t + (t >> 16)) & 0xffff
for i in range(count):
    mac, ip = b"\\x02\\0\\0\\0" + struct.pack("!H", i + 1), socket.inet_aton("192.0.2.%d" % (110 + i))
    if kind.endswith("mac"): body = b"\\x88\\xb5" + bytes(46)
    elif kind.endswith("arp"): body = b"\\x08\\x06" + struct.pack("!HHBBH", 1, 0x800, 6, 4, 1) + mac + ip + bytes(6) + host
    else:
        echo = struct.pack("!BBHHH", 8, 0, sum16(struct.pack("!BBHHH", 8, 0, 0, 7, i)), 7, i)
        head = struct.pack("!BBHHHBBH4s4s", 0x45, 0, 28, i, 0, 64, 1, 0, ip, host)
        body = b"\\x08\\0" + head[:10] + struct.pack("!H", sum16(head)) + head[12:] + echo
    s.send((bytes.fromhex("0180c200000e") if kind.startswith("near") else b"\\xff" * 6) + mac + body)
`;
test.skipIf(!canRoute || Bun.which("python3") === null || Bun.which("bridge") === null)("a worker with made-up senders leaves nothing in the host's tables, and its next runs reach the gateway", () => {
  const at = folder({ ...renderAll(VALUES), "forge.py": FORGE });
  writeFileSync(join(at, "trial.sh"), `set -e
. "${at}/host-watch.sh"; rules=$here/sandbox-host.nft mailed=$here/mailed
mount -t sysfs none /sys; mount -t tmpfs none /run; mkdir /run/netns
for n in worker gateway home; do ip netns add $n; done
for f in /proc/sys/net/ipv4/conf/*/rp_filter; do echo 0 > $f; done
for b in ${BRIDGE} ${VALUES.HOME_BRIDGE}; do ip link add $b type bridge; ip link set $b up; done
ip link set ${VALUES.HOME_BRIDGE} type bridge vlan_filtering 1; ip addr add 192.0.2.100/24 dev ${VALUES.HOME_BRIDGE}
ip link add vhome type veth peer name e netns home; ip link set vhome master ${VALUES.HOME_BRIDGE} up; ip -n home link set e up; ip -n home addr add 192.0.2.9/24 dev e
# plug <number> <slot> <bridge> <namespace> <card there> <address>
plug() {
  local c=$1i$2 far=fwpr$1p$2 i
  ip link add tap$c type veth peer name $5 netns $4; ip link add fwbr$c type bridge; ip link set fwbr$c up
  cat /sys/class/net/$3/bridge/ageing_time > /sys/class/net/fwbr$c/bridge/ageing_time
  ip link add fwln$c type veth peer name $far; ip link set $far master $3; ip link set fwln$c master fwbr$c; ip link set tap$c master fwbr$c
  for i in $far fwln$c tap$c; do ip link set $i up; echo 0 > /proc/sys/net/ipv4/conf/$i/rp_filter; done; echo 0 > /proc/sys/net/ipv4/conf/fwbr$c/rp_filter
  ip -n $4 link set $5 address 02:00:01:00:0$2:\${1:1} up; ip -n $4 addr add $6 dev $5
}
unplug() { ip link del tap${W}i0; ip link del fwln${W}i0; ip link del fwbr${W}i0; }
ping_once() { local i; for i in {1..30}; do ! ip netns exec $1 ping -c 1 -W 0.2 $2 > /dev/null || { echo "$1 to $2: arrived"; return; }; done; echo "$1 to $2: dropped"; }
echos() { awk '/^Icmp:/ && $2 ~ /^[0-9]/ { print $10 }' /proc/net/snmp; }
# What 40 frames of each kind leave behind: senders in the two bridges, neighbors, and pings that the host took in
attack() {
  local kind before
  for kind in mac arp ping nearmac neararp nearping; do
    before=$(echos); ip netns exec worker python3 $here/forge.py $kind 40; sleep 0.3
    echo "$kind: $(for b in fwbr${W}i0 ${BRIDGE}; do bridge fdb show br $b; done | grep -c ' *02:00:00:00:' ) $(ip neigh | grep -c 02:00:00:00:) $(($(echos) - before))"
    for b in fwbr${W}i0 ${BRIDGE}; do ip link set $b type bridge fdb_flush; done; ip neigh flush all
  done
}
if [ "$1" = after ]; then age=$(sed -n 's/^ *bridge-ageing //p' $here/net-up.sh); ip link set ${BRIDGE} type bridge ageing_time $((\${age:-300} * 100)); nft -f "$rules"; fi
plug ${G} 0 ${VALUES.HOME_BRIDGE} gateway home0 192.0.2.10/24; plug ${G} 1 ${BRIDGE} gateway e 198.51.100.1/28; plug ${W} 0 ${BRIDGE} worker e 198.51.100.2/28
ping_once worker 198.51.100.1
attack || true
if [ "$1" = after ]; then
  for run in {1..5}; do unplug; plug ${W} 0 ${BRIDGE} worker e 198.51.100.2/28; ping_once worker 198.51.100.1; ip netns exec worker python3 $here/forge.py mac 40; done
  ping_once gateway 198.51.100.2; ping_once gateway 192.0.2.9
  table_loaded && cards_are_filtered && echo "the watch is content"
  ip link set eth9 master fwbr${W}i0 2> /dev/null || { ip link add eth9 type dummy; ip link set eth9 master fwbr${W}i0; }
  cards_are_filtered || echo "a strange card is seen"
  ip link del eth9; ip link set fwpr${W}p0 master ${VALUES.HOME_BRIDGE}; cards_are_filtered || echo "another bridge is seen"
fi
`);
  const run = (when: string) => { const r = Bun.spawnSync(["unshare", "-n", "-m", "bash", join(at, "trial.sh"), when]); expect(r.stderr.toString()).toBe(""); return rows(r.stdout.toString()); };
  expect(run("before")).toEqual(["worker to 198.51.100.1: arrived", "mac: 80 0 0", "arp: 80 120 0", "ping: 80 0 120", "nearmac: 40 0 0", "neararp: 40 40 0", "nearping: 40 0 40"]);
  const reach = "worker to 198.51.100.1: arrived";
  expect(run("after")).toEqual([reach, ...["mac", "arp", "ping", "nearmac", "neararp", "nearping"].map((kind) => `${kind}: 0 0 0`), reach, reach, reach, reach, reach,
    "gateway to 198.51.100.2: arrived", "gateway to 192.0.2.9: arrived", "the watch is content", "a strange card is seen", "another bridge is seen"]);
});
const PINS = `UBUNTU_RELEASE=release-1\nUBUNTU_SHA256=${new Bun.CryptoHasher("sha256").update(IMAGE).digest("hex")}\n`;
const KEYS = "-----BEGIN SSH HOST KEY KEYS-----\nssh-ed25519 AAAA root@x\n-----END SSH HOST KEY KEYS-----\n";
const VM = `
firewall="$at/firewall"; mkdir -p "$firewall"
qm() {
  if [ "$1" = config ]; then sed -n 's/^qm disk resize .* \\([0-9]*G\\)$/scsi0: x:vm-1-disk-0,discard=on,size=\\1/p' "$at/calls"; return; fi
  echo "qm $*" >> "$at/calls"; echo "VM 902 at 192.0.2.10"
}
pvesh() { :; }
${LOADED}
systemctl() { return 3; }
users="$at/user.cfg"
bash() { [ "$*" = "$here/preflight.sh" ] && echo "OK all"; }
${BRIDGED}
pve-firewall() { echo "pve-firewall $*, files: $(ls "$firewall" | grep -v cluster)" >> "$at/calls"; echo 'Status: enabled/running'; }
wget() { echo wget >> "$at/calls"; while [ "$1" != -O ]; do shift; done; printf '${IMAGE}' > "$2"; }
socat() { echo "socat $*" >> "$at/calls"; cat "$at/serial"; }
`;
const VM_FILES = { ...HOST_RULE, ...BRIDGED_FILES, "user.cfg": "user:root@pam:1:0:::::\nacl:1:/:root@pam:Administrator:\n", "pins.env": PINS, "admin.pub": "ssh-ed25519 AAAA\n", serial: `boot\n${KEYS}login:\n` };
const MACHINES = [["gateway", VALUES.GATEWAY_ID!], ["worker", VALUES.WORKER_ID!]] as const;
const option = (call: string, name: string) => call.split(" ").at(call.split(" ").indexOf(`--${name}`) + 1);
test.each(MACHINES)("the build of the %s filters the machine before it starts", (role, id) => {
  const run = play("vm-build.sh", role, VM, VM_FILES);
  expect(run.err).toBe("");
  expect(run.code).toBe(0);
  quiet(run.out);
  expect(run.text(`firewall/${id}.fw`)).toBe(FILES[`build-${role}.fw`]!);
  expect(run.calls.map((c) => c.replace(/ --.*/, ""))).toEqual(["wget", `qm create ${id}`, `qm disk resize ${id} scsi0 ${role === "gateway" ? 8 : VALUES.WORKER_DISK_GB}G`,
    `pve-firewall status, files: ${id}.fw`, `qm start ${id}`, `socat -u UNIX-CONNECT:/var/run/qemu-server/${id}.serial0 -`]);
  const create = run.calls[1]!;
  for (const [name, value] of Object.entries({ cpu: "x86-64-v3", balloon: "0", agent: "0", onboot: "0", scsihw: "virtio-scsi-pci", machine: VALUES.MACHINE!, serial0: "socket",
    vga: "serial0", ciupgrade: "0", cores: role === "gateway" ? "1" : "6", memory: role === "gateway" ? "1024" : "16384", nameserver: VALUES.RESOLVER!,
    net0: `${VALUES.NIC_MODEL},bridge=${VALUES.HOME_BRIDGE},firewall=1,tag=${VALUES.VLAN_TAG}`,
    ipconfig0: `ip=${role === "gateway" ? VALUES.GATEWAY_HOME_IP : VALUES.BUILD_IP}/${VALUES.HOME_PREFIX},gw=${VALUES.ROUTER}` })) expect([name, option(create, name)]).toEqual([name, value]);
  expect(option(create, "scsi0")).toMatch(new RegExp(`^${VALUES.STORAGE}:0,import-from=HERE/ubuntu\\.img,backup=0,discard=on,mbps_rd=\\d+,mbps_wr=\\d+$`));
  expect(run.text(`${role}.console`)).toBe(`boot\n${KEYS}`);
});
test("an image that is already here is checked too, and not fetched again", () => {
  expect(play("vm-build.sh", "worker", VM, { ...VM_FILES, "ubuntu.img": IMAGE }).calls).not.toContain("wget");
  expect(play("vm-build.sh", "worker", VM, { ...VM_FILES, "ubuntu.img": "changed" })).toMatchObject({ code: 1, out: "", calls: [] });
});
test.each([
  ["the pinned hash is no hash", "", { "pins.env": "UBUNTU_RELEASE=release-1\nUBUNTU_SHA256=abc\n" }, VALUES],
  ...[["everything", "/", USER], ["all machines", "/vms", USER], ["the gateway", `/vms/${VALUES.GATEWAY_ID}`, USER], ["a pool", "/pool/x", `a@pve,${USER}`], ["everything with its token", "/", TOKEN]]
    .map(([what, path, who]): [string, string, Record<string, string>, typeof VALUES] => [`the runner has a right to ${what}`, "", { "user.cfg": `acl:1:${path}:${who}:PVEVMUser:\n` }, VALUES]),
  ["the runner is in a group", "", { "user.cfg": `group:x:a@pve,${USER}:a comment:\n` }, VALUES],
  ["another image arrives", "wget() { while [ \"$1\" != -O ]; do shift; done; printf changed > \"$2\"; }", {}, VALUES],
  ["the number is taken", "pvesh() { return 1; }", {}, VALUES],
  ["the watch still runs", `systemctl() { [ "$*" = "is-active --quiet sandbox-watch.timer" ]; }`, {}, VALUES],
  ["a look is still under way", `systemctl() { [ "$1 $2" != "is-active sandbox-watch.service" ] || { echo activating; return 3; }; [ "$1" != is-active ]; }`, {}, VALUES],
  ["the undo of the bridge is still armed", `systemctl() { [ "$*" = "is-active --quiet sandbox-net-undo.timer" ]; }`, {}, VALUES],
  ["the host's own rule is missing", "nft() { return 1; }", {}, VALUES],
  ["the host is not fit", "bash() { echo 'OK one'; echo 'STOP too little memory'; return 1; }", {}, VALUES],
  ["preflight.sh does not run", "bash() { return 127; }", {}, VALUES],
  ["somebody still has a right to the number", "", { "user.cfg": `acl:0:/vms/${VALUES.WORKER_ID}:x@pve:SandboxRunner:\n` }, VALUES],
  ["the list of rights cannot be read", 'rm "$users"', {}, VALUES],
  ["the administrator's key is missing", "", { "admin.pub": "" }, VALUES],
  ["the administrator's key has a comment", "", { "admin.pub": "ssh-ed25519 AAAA me@example.invalid\n" }, VALUES],
  ["the worker's disk is over 60 GB", "", {}, { ...VALUES, WORKER_DISK_GB: "61" }],
  ...WRONG_RULE.map(([what, files]): [string, string, Record<string, string>, typeof VALUES] => [what, "", files, VALUES]),
])("no machine is made when %s", (_what, setup, files, values) => {
  const run = play("vm-build.sh", "worker", VM + setup, { ...VM_FILES, ...files }, values);
  expect(run).toMatchObject({ code: 1, out: "" });
  expect(run.err).toStartWith("STOP ");
  expect(run.calls.filter((c) => c.startsWith("qm"))).toEqual([]);
  expect(run.has(`firewall/${VALUES.WORKER_ID}.fw`)).toBe(false);
});
test("a host that is not fit is told why", () => {
  const run = play("vm-build.sh", "worker", `${VM}bash() { echo 'OK one'; echo 'STOP too little memory'; return 1; }`, VM_FILES);
  expect(rows(run.err)).toEqual(["STOP too little memory", "STOP the host is not fit, see above"]);
});
test("a right to another machine whose number begins alike does not stop the build", () => {
  expect(play("vm-build.sh", "worker", VM, { ...VM_FILES, "user.cfg": `acl:0:/vms/${VALUES.WORKER_ID}1:x@pve:PVEVMUser:\n` })).toMatchObject({ code: 0 });
});
test("the runner's right to the worker does not stop a new gateway, and neither do other users' rights", () => {
  const others = `user:${USER}:1:0:::::\ngroup:x:a@pve,${USER}2:${USER}:\nacl:1:/:a@pve,${USER}2,@x:Administrator:\nacl:0:/vms/${VALUES.WORKER_ID}:${USER},${TOKEN}:SandboxRunner:\n`;
  expect(play("vm-build.sh", "gateway", VM, { ...VM_FILES, "user.cfg": others })).toMatchObject({ code: 0, err: "" });
});
test("the machine does not start when another program's rule came in front while it was being made", () => {
  const files = { ...VM_FILES, "saved/late": SAVED.replace(JUMP, `-A FORWARD -i br0 -j ACCEPT\n${JUMP}`) };
  const run = play("vm-build.sh", "worker", `${VM}iptables-save() { if grep -q "^qm create" "$at/calls"; then cat "$at/saved/late"; else cat "$at/saved/iptables"; fi; }`, files);
  expect(run).toMatchObject({ code: 1, out: "", err: expect.stringContaining("do not all reach") });
  expect(run.calls.some((c) => c.startsWith("qm create"))).toBe(true);
  expect(run.calls.some((c) => c.startsWith("qm start"))).toBe(false);
});
test("the machine does not start when its disk kept its size, although Proxmox reported no error", () => {
  const run = play("vm-build.sh", "worker", `${VM}qm() { echo "qm $*" >> "$at/calls"; [ "$1" != config ] || echo 'scsi0: x:vm-1-disk-0,size=3584M'; }`, VM_FILES);
  expect(run).toMatchObject({ code: 1, out: "", err: expect.stringContaining("larger") });
  expect(run.calls.some((c) => c.startsWith("qm start"))).toBe(false);
});
test.each([
  ["has changes to come", "echo 'Status: enabled/running (pending changes)'"],
  ["warns", "echo 'errors in rule' >&2; echo 'Status: enabled/running'"],
])("the machine does not start while the firewall %s", (_what, status) => {
  const run = play("vm-build.sh", "worker", `${VM}pve-firewall() { ${status}; }`, VM_FILES);
  expect(run).toMatchObject({ code: 1, out: "" });
  expect(run.calls.some((c) => c.startsWith("qm start"))).toBe(false);
});
test.each(NOT_SEEN)("no machine is made when %s", (_what, setup, files) => {
  const run = play("vm-build.sh", "worker", `${VM}${setup}`, { ...VM_FILES, ...files });
  expect(run).toMatchObject({ code: 1, out: "", err: expect.stringContaining("do not all reach") });
  expect(run.calls.filter((c) => c.startsWith("qm"))).toEqual([]);
});
test.each([["create", 0], ["disk", 0], ["start", 1]])("the build stops when qm %s fails", (verb, started) => {
  const run = play("vm-build.sh", "worker", VM + FAILS(verb), VM_FILES);
  expect(run).toMatchObject({ code: 1, out: "" });
  expect(run.calls.filter((c) => c.startsWith("qm start"))).toHaveLength(started);
});
test("a first boot that shows no host keys is reported", () => {
  expect(play("vm-build.sh", "worker", VM, { ...VM_FILES, serial: "boot\n" })).toMatchObject({ code: 1, out: "", err: expect.stringContaining("host keys") });
});

// The machine's settings as Proxmox keeps them, with one section for each snapshot.
const UNFINISHED = "name: sandbox-worker\n", FINISHED = `${UNFINISHED}parent: clean\n\n[clean]\n${UNFINISHED}`;
const finish = (role: string, setup = "", files: Record<string, string> = {}) => play("vm-finish.sh", role, `${VM}
name=sandbox-${role} state=stopped users="$at/user.cfg" settings="$at/worker.conf" storage="$at/storage.cfg"; ${READY}
qm() { case "$1" in
  config) printf '%s\\n' 'agent: 0' "name: $name" ;;
  status) echo "status: $state" ;;
  *) echo "qm $*" >> "$at/calls"; echo "update VM: -net0 x,bridge=${VALUES.HOME_BRIDGE}" ;;
esac; }
bash() { echo "bash $*" >> "$at/calls"; }
pve-firewall() { echo "pve-firewall $1" >> "$at/calls"; if [ "$1" = status ]; then echo 'Status: enabled/running'; else echo 'rules of 192.0.2.10'; fi; }
${setup}`, { "worker.conf": UNFINISHED, "storage.cfg": HOST_FILES["storage.cfg"], ...files });
test.each(MACHINES)("finishing the %s takes away the build's network and sets the final cards", (role, id) => {
  const run = finish(role);
  expect(run).toMatchObject({ code: 0, err: "" });
  quiet(run.out);
  const home = `--net0 ${VALUES.NIC_MODEL},bridge=${VALUES.HOME_BRIDGE},firewall=1,tag=${VALUES.VLAN_TAG} `;
  const cards = role === "gateway" ? `${home}--net1 ${VALUES.NIC_MODEL},bridge=${BRIDGE},firewall=1` : `--net0 ${VALUES.NIC_MODEL},bridge=${BRIDGE},firewall=1`;
  expect(run.calls).toEqual([
    // First, so that from here on no start gets past the check until the final file is there.
    `qm set ${id} --hookscript ${VALUES.SNIPPETS}:snippets/sandbox-start-check.sh`,
    `qm set ${id} --delete ide2,ciuser,ciupgrade,sshkeys,ipconfig0,nameserver ${cards}`,
    "pve-firewall compile",
    "pve-firewall status",
    `bash HERE/${HOOK} ${id} finish`,
    // The snapshot holds the hardware and the check, so it comes after them. Only then may the runner start the machine.
    ...(role === "worker" ? [`qm snapshot ${id} clean`, "bash HERE/api-token.sh --rule"] : []),
  ]);
  expect(run.text(`firewall/${id}.fw`)).toBe(FILES[`${role}.fw`]!);
  expect(run.text(HOOK)).toBe(FILES["start-check.sh"]!);
  if (process.platform !== "win32") expect(statSync(join(run.at, HOOK)).mode & 0o777).toBe(0o755);
});
test.each([
  ["takes no snippets", HOST_FILES["storage.cfg"].replace("iso,snippets", "iso")],
  ["is not there", HOST_FILES["storage.cfg"].replace(`dir: ${VALUES.SNIPPETS}`, "dir: other")],
])("finishing changes nothing when the storage for the start check %s, and does not change the storage", (_what, storage) => {
  const run = finish("worker", "", { "storage.cfg": storage });
  expect(run).toMatchObject({ code: 1, out: "", err: expect.stringContaining("snippets"), calls: [] });
  expect(run.has(`firewall/${VALUES.WORKER_ID}.fw`) || run.has(HOOK)).toBe(false);
  expect(run.text("storage.cfg")).toBe(storage.replace("path VZ", "path HERE/vz"));
});
test("finishing changes no setting when the start check cannot be put in place", () => {
  expect(finish("worker", "install() { return 1; }")).toMatchObject({ code: 1, out: "", err: expect.stringContaining("could not be put in place"), calls: [] });
});
test("the worker gets neither cards nor a snapshot when the start check cannot be set", () => {
  const run = finish("worker", FAILS("set"));
  expect(run).toMatchObject({ code: 1, out: "" });
  expect(run.calls).toEqual([`qm set ${VALUES.WORKER_ID} --hookscript ${VALUES.SNIPPETS}:snippets/sandbox-start-check.sh`]);
});
test("the worker gets no snapshot and the runner no right when the start check would refuse it", () => {
  const run = finish("worker", `bash() { echo "bash $*" >> "$at/calls"; [[ "$*" != *finish ]]; }`);
  expect(run).toMatchObject({ code: 1, out: "", err: expect.stringContaining("start check") });
  expect(run.calls.at(-1)).toBe(`bash HERE/${HOOK} ${VALUES.WORKER_ID} finish`);
});
test.each([
  ["was not built here", "name=other"],
  ["still runs", "state=running"],
])("finishing changes nothing on a machine that %s", (_what, setup) => {
  const run = finish("worker", setup);
  expect(run).toMatchObject({ code: 1, out: "", calls: [] });
  expect(run.has(`firewall/${VALUES.WORKER_ID}.fw`)).toBe(false);
});
test.each([
  ["has its snapshot", FINISHED],
  ["has settings that cannot be read", undefined],
])("finishing changes nothing on a worker that %s", (_what, conf) => {
  // The compiler would warn. The firewall file of the first finish has to stay all the same.
  const run = finish("worker", `${conf === undefined ? 'rm "$settings"' : ""}\npve-firewall() { echo 'errors in rule' >&2; }`, { "worker.conf": conf ?? "", [`firewall/${VALUES.WORKER_ID}.fw`]: "first" });
  expect(run).toMatchObject({ code: 1, out: "", err: expect.stringContaining("build it again"), calls: [] });
  expect(run.text(`firewall/${VALUES.WORKER_ID}.fw`)).toBe("first");
});
test.each([
  ["warns", `pve-firewall() { if [ "$1" = status ]; then echo 'Status: enabled/running'; else echo 'errors in rule' >&2; fi; }`],
  ["fails", `pve-firewall() { [ "$1" = status ]; }`],
])("when the firewall's compiler %s, the machine gets a file that lets nothing through and no snapshot", (_what, setup) => {
  const run = finish("worker", setup);
  expect(run).toMatchObject({ code: 1, out: "" });
  // A person can still start this machine by hand. No address or port stands in the file, so no rule can hold a mistake.
  expect(rows(run.text(`firewall/${VALUES.WORKER_ID}.fw`))).toEqual(["[OPTIONS]", "enable: 1", "policy_in: DROP", "policy_out: DROP", "[RULES]", "IN DROP", "OUT DROP"]);
  expect(run.calls.filter((c) => c.includes("snapshot"))).toEqual([]);
});
const FAILS = (verb: string) => `eval "$(declare -f qm | sed '1s/qm/real_qm/')"; qm() { real_qm "$@"; [ "$1" != ${verb} ]; }`;
test.each([
  ["the cards cannot be set", `eval "$(declare -f qm | sed '1s/qm/real_qm/')"; qm() { real_qm "$@"; [[ "$*" != "set "*--net0* ]]; }`],
  ["the firewall does not take up its file", "pve-firewall() { [ \"$1\" != status ] || echo 'Status: enabled/running (pending changes)'; }"],
])("the worker gets no snapshot when %s", (_what, setup) => {
  const run = finish("worker", setup);
  expect(run).toMatchObject({ code: 1, out: "" });
  expect(run.calls.filter((c) => c.includes("snapshot") || c.endsWith("--rule"))).toEqual([]);
});
test("the runner may not start a worker whose snapshot failed", () => {
  const run = finish("worker", FAILS("snapshot"));
  expect(run).toMatchObject({ code: 1, out: "" });
  expect(run.calls.filter((c) => c.endsWith("--rule"))).toEqual([]);
});
test("when only the runner's rule fails, the way on is named", () => {
  expect(finish("worker", `bash() { [[ "$*" == *finish ]]; }`)).toMatchObject({ code: 1, out: "", err: expect.stringContaining("api-token.sh --rule") });
});

// api-token.sh. The planted value is put together here, so that no secret scan trips over it.
const PLANTED = ["01234567", "89ab", "cdef", "0123", "456789abcdef"].join("-");
const ACL = `pveum acl modify /vms/${VALUES.WORKER_ID}`;
const RULE = [`${ACL} --users ${USER} --roles SandboxRunner --propagate 0`, `${ACL} --tokens ${TOKEN} --roles SandboxRunner --propagate 0`];
const PRIVS = "VM.Audit VM.PowerMgmt VM.Snapshot.Rollback";
const PVEUM = `
users="$at/user.cfg" settings="$at/worker.conf"
[ -e "$settings" ] || echo '[clean]' > "$settings"
pveum() {
  echo "pveum $*" >> "$at/calls"
  case "$*" in
    "user token add"*) echo '{"full-tokenid":"x","info":{"privsep":1},"value":"${PLANTED}"}'; echo 'leak ${PLANTED}' >&2; echo "token:${TOKEN}:0:1::" >> "$users" ;;
    "user token permissions"*) echo 'path and three permissions' ;;
    *) echo "noise about ${USER}" ;;
  esac
}
`;
test("api-token makes the narrow role, user and token, and keeps the value to its file", () => {
  const run = play("api-token.sh", "", PVEUM, { "user.cfg": "user:root@pam:1:0:::::\n" });
  expect(run).toMatchObject({ code: 0, err: "" });
  expect(run.out).toEndWith("path and three permissions\n");
  quiet(run.out);
  for (const file of readdirSync(run.at)) if (file !== "token") expect([file, run.text(file).includes(PLANTED)]).toEqual([file, false]);
  expect(run.out).not.toContain(PLANTED);
  expect(run.text("token")).toBe(`${PLANTED}\n`);
  if (process.platform !== "win32") expect(statSync(join(run.at, "token")).mode & 0o777).toBe(0o600);
  expect(run.calls).toEqual([`pveum role add SandboxRunner --privs ${PRIVS}`, `pveum user add ${USER}`,
    `pveum user token add ${USER} ${VALUES.RUNNER_TOKEN_NAME} --privsep 1 --output-format json`, ...RULE, `pveum user token permissions ${USER} ${VALUES.RUNNER_TOKEN_NAME}`]);
});
test("a role and user that are there already are set to the same rights", () => {
  const run = play("api-token.sh", "", PVEUM, { "user.cfg": `user:${USER}:1:0:::::\nrole:SandboxRunner:VM.Allocate:\n` });
  expect(run.code).toBe(0);
  expect(run.calls[0]).toBe(`pveum role modify SandboxRunner --privs ${PRIVS}`);
  expect(run.calls).not.toContain(`pveum user add ${USER}`);
});
test("api-token does not touch a token that is there already", () => {
  expect(play("api-token.sh", "", PVEUM, { "user.cfg": `user:${USER}:1:0:::::\ntoken:${TOKEN}:0:1::\n` })).toMatchObject({ code: 1, out: "", calls: [] });
  expect(play("api-token.sh", "", PVEUM, { "user.cfg": "", token: "old\n" })).toMatchObject({ code: 1, out: "", calls: [] });
});
test.each([
  ["gives no value", "echo '{}'", ""],
  ["fails", "echo 'bad' >&2; return 1", ""],
])("api-token leaves no empty file behind when Proxmox %s", (_what, answer) => {
  const run = play("api-token.sh", "", `users="$at/user.cfg" settings="$at/worker.conf"\necho '[clean]' > "$settings"\npveum() { case "$*" in "user token add"*) ${answer} ;; esac; }`, { "user.cfg": "" });
  expect(run).toMatchObject({ code: 1, out: "" });
  expect(run.has("token")).toBe(false);
});
test.each([["role", "role add"], ["user", "user add"]])("api-token makes no token when the %s cannot be made", (_what, verb) => {
  const run = play("api-token.sh", "", `${PVEUM}eval "$(declare -f pveum | sed '1s/pveum/real_pveum/')"; pveum() { real_pveum "$@"; [ "$1 $2" != "${verb}" ]; }`, { "user.cfg": "" });
  expect(run).toMatchObject({ code: 1, out: "", err: expect.stringContaining("could not be") });
  expect(run.calls.filter((c) => c.includes("token") || c.includes("acl"))).toEqual([]);
  expect(run.has("token")).toBe(false);
});
test("api-token --forget deletes the value and nothing else", () => {
  const run = play("api-token.sh", "--forget", PVEUM, { token: "x", other: "x" });
  expect(run).toMatchObject({ code: 0, err: "", calls: [] });
  expect([run.has("token"), run.has("other")]).toEqual([false, true]);
});
test("api-token --rule sets the rule again, and does nothing before there is a token", () => {
  const made = play("api-token.sh", "--rule", PVEUM, { "user.cfg": `user:${USER}:1:0:::::\ntoken:${TOKEN}:0:1::\n` });
  expect(made).toMatchObject({ code: 0, err: "", calls: RULE });
  quiet(made.out);
  expect(play("api-token.sh", "--rule", PVEUM, { "user.cfg": `user:${USER}2:1:0:::::\ntoken:${TOKEN}2:0:1::\n` })).toMatchObject({ code: 0, calls: [] });
  expect(play("api-token.sh", "--rule", PVEUM)).toMatchObject({ code: 1, out: "", calls: [] });
  expect(play("api-token.sh", "--rule", `${PVEUM}pveum() { return 1; }`, { "user.cfg": `token:${TOKEN}:0:1::\n` })).toMatchObject({ code: 1, out: "" });
});
test.each([
  ["is not finished", { "worker.conf": UNFINISHED }, ""],
  ["is not there", {}, 'rm "$settings"'],
])("api-token gives the runner no right to a worker that %s", (_what, files, setup) => {
  for (const args of ["", "--rule"]) for (const token of ["", `token:${TOKEN}:0:1::\n`]) {
    const run = play("api-token.sh", args, PVEUM + setup, { "user.cfg": token, ...files });
    expect(run).toMatchObject({ code: 1, out: "", err: expect.stringContaining("not finished"), calls: [] });
    expect(run.has("token")).toBe(false);
  }
  expect(play("api-token.sh", "--forget", PVEUM + setup, { token: "x", ...files })).toMatchObject({ code: 0, calls: [] });
});
test("api-token refuses other arguments", () => {
  for (const args of ["--other", "--rule x"]) expect(play("api-token.sh", args, PVEUM)).toMatchObject({ code: 2, out: "", calls: [] });
});

// host-watch.sh
const W = VALUES.WORKER_ID, G = VALUES.GATEWAY_ID;
const WATCH = `
firewall="$at/firewall" storage="$at/storage.cfg" units="$at/units"; mkdir -p "$units"; ${READY}
${LOADED}
${BRIDGED}
pve-firewall() { echo 'Status: enabled/running'; }
lvs() { [ "\${!#}" = pve/data ] && echo '  50.00 3.00'; }
qm() {
  if [ "$1" = config ]; then case "$3 $4" in "--current 1") cat "$at/$2.conf" ;; "--current 0") cat "$at/$2.\$([ -e "$at/$2.next" ] && echo next || echo conf)" ;; *) return 1 ;; esac; return; fi
  echo "qm $*" >> "$at/calls"; [ "$1" != status ] || echo 'status: stopped'
}
sendmail() { echo "sendmail $*" >> "$at/calls"; cat >> "$at/mail"; }
systemctl() { [ "$*" != "is-active --quiet sandbox-watch.timer" ] || return 0; [ "$*" != "is-active sandbox-watch.service" ] || { echo inactive; return 3; }; echo "systemctl $*" >> "$at/calls"; }
`;
// What Proxmox makes of the calls of vm-build.sh and vm-finish.sh, so that a change to one of them alone fails here. The
// form of the values, and what Proxmox adds, are as its code writes them. No real host has shown them yet.
function settingsOf(role: string, id: string): string {
  const calls = [...play("vm-build.sh", role, VM, VM_FILES).calls, ...finish(role).calls].filter((c) => c.startsWith("qm "));
  const now: Record<string, string> = { meta: "creation-qemu=9.2.0,ctime=1", smbios1: "uuid=00000000-0000-4000-8000-000000000000", vmgenid: "00000000-0000-4000-8000-000000000001" };
  for (const call of calls) {
    const words = call.split(" ");
    if (words[1] === "disk") now.scsi0 += `,size=${words[5]}`;
    if (words[1] === "snapshot") now.parent = words[3]!;
    if (words[1] !== "create" && words[1] !== "set") continue;
    for (let i = 3; i < words.length; i += 2) {
      const name = words[i]!.slice(2), value = words[i + 1]!;
      if (name === "delete") for (const gone of value.split(",")) delete now[gone];
      else if (/^net\d$/.test(name)) now[name] = value.replace(/^[^,]*/, "$&=BC:24:11:0A:0B:0C");
      else if (name === "scsi0") now[name] = value.replace(/:0,import-from=[^,]*/, `:vm-${id}-disk-1`);
      else now[name] = value;
    }
  }
  return Object.keys(now).sort().map((name) => `${name}: ${now[name]}\n`).join("");
}
const SETTINGS = { [`${W}.conf`]: settingsOf("worker", W!), [`${G}.conf`]: settingsOf("gateway", G!) };
const WATCH_FILES = { ...HOST_RULE, ...BRIDGED_FILES, ...SETTINGS, [HOOK]: FILES["start-check.sh"]!, "storage.cfg": HOST_FILES["storage.cfg"], [`firewall/${W}.fw`]: FILES["worker.fw"]!, [`firewall/${G}.fw`]: FILES["gateway.fw"]! };
const without = (name: string) => Object.fromEntries(Object.entries(WATCH_FILES).filter(([n]) => n !== name));
const STOPPED = [G, W].map((id) => `qm stop ${id} --skiplock 1 --timeout 20`);
test("the watch is quiet while all is well", () => {
  const run = play("host-watch.sh", "", WATCH, WATCH_FILES);
  expect(run).toMatchObject({ code: 0, err: "", calls: [] });
  quiet(run.out);
});
const change = (id: string, from: string | RegExp, to: string, file = "conf") => {
  const old = SETTINGS[`${id}.conf`]!, text = old.replace(from, to);
  if (text === old) throw new Error(`nothing to change for ${from}`);
  return { ...WATCH_FILES, [`${id}.${file}`]: text };
};
const more = (id: string, line: string, file = "conf") => change(id, "agent: 0\n", `agent: 0\n${line}\n`, file);
// What fails for both machines alike, and the name of the setting that is told.
const OTHER_SETTINGS = (id: string): [string, string, Record<string, string>][] => [
  ["has no start check", "hookscript", change(id, /hookscript: .*\n/, "")],
  ["has another start check", "hookscript", change(id, "sandbox-start-check", "other")],
  ["has settings that cannot be read", "none can be read", without(`${id}.conf`)],
  ["has a card without the firewall", "net0", change(id, "firewall=1", "firewall=0")],
  ["has a card that does not name the firewall", "net0", change(id, ",firewall=1", "")],
  ["has a card on another bridge", "net0", change(id, /bridge=[^,\n]*/, "bridge=vmbr7")],
  ["has a card with another tag", "net0", change(id, /(net0: .*),firewall=1.*/, "$1,firewall=1,tag=7")],
  ["has a card of another model", "net0", change(id, /net0: [a-z0-9]*=/, "net0: rtl8139=")],
  ["has a card that carries more networks", "net0", change(id, /(net0: .*)/, "$1,trunks=2-9")],
  ["has a card too many", "net7", more(id, `net7: virtio=BC:24:11:00:00:01,bridge=${BRIDGE},firewall=1`)],
  ["has no card", "net0", change(id, /net0: .*\n/, "")],
  ["has arguments of its own", "args", more(id, "args: -netdev user,id=x -device virtio-net-pci,netdev=x")],
  ["has a device of the host", "hostpci0", more(id, "hostpci0: 0000:01:00,pcie=1")],
  ["has a USB device of the host", "usb0", more(id, "usb0: host=1-1")],
  ["has a folder of the host", "virtiofs0", more(id, "virtiofs0: share")],
  ["has a shared memory file", "ivshmem", more(id, "ivshmem: size=32")],
  ["has a serial port of the host", "serial1", more(id, "serial1: /dev/ttyS0")],
  ["has a second disk", "scsi1", more(id, "scsi1: other:vm-100-disk-0,size=8G")],
  ["has another machine's disk", "scsi0", change(id, `vm-${id}-disk`, "vm-100-disk")],
  ["has a disk of another size", "scsi0", change(id, /size=[0-9]+G/, "size=999G")],
  ["passes on virtualization", "cpu", change(id, "cpu: x86-64-v3", "cpu: host")],
  ["starts with the host", "onboot", change(id, "onboot: 0", "onboot: 1")],
  ["has the guest agent on", "agent", change(id, "agent: 0", "agent: 1")],
  ["wakes up from a saved state", "vmstate", more(id, "vmstate: x:vm-1-state-suspend")],
  ["gets another card at its next start", "net0", change(id, "firewall=1", "firewall=0", "next")],
  ["loses its start check at its next start", "hookscript", change(id, /hookscript: .*\n/, "", "next")],
];
// The start check is asked about all of them further down. Here a few are enough, because the function is the same.
const NO_CHECK = (id: string): [string, string, Record<string, string>][] => [0, 1, 2, 3, -2, -1].map((i) => OTHER_SETTINGS(id).at(i)!).map(([what, , files]) => [what, "", files]);
const UNSAFE: [string, string, Record<string, string>][] = [
  ["nft fails", "nft() { return 1; }", WATCH_FILES],
  ...WRONG_RULE.map(([what, files]): [string, string, Record<string, string>] => [what, "", { ...WATCH_FILES, ...files }]),
  ["the firewall is off", "pve-firewall() { echo 'Status: disabled/running'; }", WATCH_FILES],
  ["the firewall warns", "pve-firewall() { echo x >&2; echo 'Status: enabled/running'; }", WATCH_FILES],
  ...[...NOT_SEEN, ...NOT_CLOSED].map(([what, setup, files]): [string, string, Record<string, string>] => [what, setup, { ...WATCH_FILES, ...files }]),
  ["the gateway's file is missing", "", without(`firewall/${G}.fw`)],
  ["the gateway's file is switched off", "", { ...WATCH_FILES, [`firewall/${G}.fw`]: FILES["gateway.fw"]!.replace("enable: 1", "enable: 0") }],
  ...NO_CHECK(G!).map(([what, ...rest]): (typeof UNSAFE)[number] => [`the gateway ${what}`, ...rest]),
  ["the file of the start check was changed", "", { ...WATCH_FILES, [HOOK]: "#!/bin/bash\nexit 0\n" }],
  ["the file of the start check is gone", "", without(HOOK)],
  ["the storage takes no snippets any more", "", { ...WATCH_FILES, "storage.cfg": HOST_FILES["storage.cfg"].replace("iso,snippets", "iso") }],
  ["the gateway's file is still the build's", "", { ...WATCH_FILES, [`firewall/${G}.fw`]: FILES["build-gateway.fw"]! }],
];
test.each([...UNSAFE, ...NO_CHECK(W!).map(([what, ...rest]): (typeof UNSAFE)[number] => [`the worker ${what}`, ...rest]), ["the worker's file is missing", "", without(`firewall/${W}.fw`)] as (typeof UNSAFE)[number]])("the watch stops both machines and mails root when %s", (_what, setup, files) => {
  const run = play("host-watch.sh", "", WATCH + setup, files);
  expect(run.code).toBe(1);
  expect(run.calls.filter((c) => c.startsWith("qm stop"))).toEqual(STOPPED);
  expect(run.calls).toContain("sendmail -i root");
  expect(run.text("mail")).toMatch(/^Subject: sandbox: .+\n\n/);
  expect(run.text("mail")).toContain("both are off now");
});
test.each([[G!, 0], [G!, 1], [W!, 0]])("the watch stops both machines when card %s i%d runs beside its firewall bridge", (id, slot) => {
  const card = `${id}i${slot}`, { [`net/fwbr${card}/brif/tap${card}`]: _, ...running } = { ...WATCH_FILES, ...cardOf(id, slot) };
  expect(play("host-watch.sh", "", WATCH, { ...WATCH_FILES, ...cardOf(id, slot) })).toMatchObject({ code: 0, calls: [] });
  const run = play("host-watch.sh", "", WATCH, running);
  expect(run.calls.filter((c) => c.startsWith("qm stop"))).toEqual(STOPPED);
  expect(run.text("mail")).toContain("does not go through its firewall bridge");
  // A card that is only being put in place.
  expect(play("host-watch.sh", "", `${WATCH}sleep() { mkdir -p "$net/fwbr${card}/brif/tap${card}"; }`, running)).toMatchObject({ code: 0, calls: [] });
});
// A running machine's card as Proxmox's code puts it in place: on a firewall bridge of its own, with one end of a pair whose
// other end is on the card's bridge. The firewall bridge takes over how long the other one remembers a sender.
function cardOf(id: string, slot: number, home = VALUES.HOME_BRIDGE!): Record<string, string> {
  const card = `${id}i${slot}`, far = `fwpr${id}p${slot}`, atHome = card === `${G}i0`;
  return {
    [`net/tap${card}/x`]: "", [`net/fwbr${card}/brif/tap${card}`]: "", [`net/fwbr${card}/brif/fwln${card}`]: "", [`net/fwbr${card}/bridge/ageing_time`]: atHome ? "30000\n" : "0\n",
    [`net/fwln${card}/iflink`]: "41\n", [`net/${far}/ifindex`]: "41\n", [`net/${atHome ? home : BRIDGE}/brif/${far}`]: "",
    [`net/${VALUES.HOME_BRIDGE}/bridge/vlan_filtering`]: home === VALUES.HOME_BRIDGE ? "1\n" : "0\n",
  };
}
const moved = (files: Record<string, string>, from: string, to?: string) => {
  const { [from]: text, ...rest } = files;
  if (text === undefined) throw new Error(`no ${from}`);
  return to === undefined ? rest : { ...rest, [to]: text };
};
test.each([[G!, 0], [G!, 1], [W!, 0]])("the watch stops both machines when the firewall bridge of card %s i%d leads elsewhere or holds something else", (id, slot) => {
  const card = `${id}i${slot}`, far = `fwpr${id}p${slot}`, files = { ...WATCH_FILES, ...cardOf(id, slot) }, own = card === `${G}i0` ? VALUES.HOME_BRIDGE : BRIDGE;
  const other = own === BRIDGE ? VALUES.HOME_BRIDGE : "vmbr7";
  const wrong: [string, Record<string, string>][] = [
    ["its other end is on another bridge", moved(files, `net/${own}/brif/${far}`, `net/${other}/brif/${far}`)],
    ["its other end is on no bridge", moved(files, `net/${own}/brif/${far}`)],
    ["a card of the host is on it", { ...files, [`net/fwbr${card}/brif/eno1`]: "" }],
    ["another machine is on it", { ...files, [`net/fwbr${card}/brif/tap100i0`]: "" }],
    ["its way out is gone", moved(files, `net/fwbr${card}/brif/fwln${card}`)],
    ["its way out is the end of another pair", { ...files, [`net/fwln${card}/iflink`]: "42\n" }],
    ["nobody can tell which pair it is", moved(moved(files, `net/fwln${card}/iflink`), `net/${far}/ifindex`)],
    ...(own === BRIDGE ? [["it learns who sends", { ...files, [`net/fwbr${card}/bridge/ageing_time`]: "30000\n" }]] as [string, Record<string, string>][] : []),
  ];
  for (const [what, changed] of wrong) {
    const run = play("host-watch.sh", "", WATCH, changed);
    expect([what, run.calls.filter((c) => c.startsWith("qm stop"))]).toEqual([what, STOPPED]);
    expect(run.text("mail")).toContain("does not go through its firewall bridge");
  }
});
test("on a home bridge that knows no tags, the gateway's card belongs on the bridge that Proxmox makes for the tag", () => {
  const files = { ...WATCH_FILES, ...cardOf(G!, 0, `${VALUES.HOME_BRIDGE}v${VALUES.VLAN_TAG}`) };
  expect(play("host-watch.sh", "", WATCH, files)).toMatchObject({ code: 0, calls: [] });
  expect(play("host-watch.sh", "", WATCH, { ...files, [`net/${VALUES.HOME_BRIDGE}/bridge/vlan_filtering`]: "1\n" })).toMatchObject({ code: 1 });
});
test("the watch says so when a machine does not stop, and still tries the other", () => {
  const run = play("host-watch.sh", "", `${WATCH}nft() { return 1; }\nqm() { echo "qm $*" >> "$at/calls"; [ "$1" = status ] && echo 'status: running'; }`, WATCH_FILES);
  expect(run.calls.filter((c) => c.startsWith("qm stop"))).toEqual(STOPPED);
  expect(run.text("mail")).toContain("NOT off");
});
test("a stop that fails is told, also when the machine reads as stopped because it is only starting", () => {
  const run = play("host-watch.sh", "", `${WATCH}nft() { return 1; }\n${FAILS("stop")}`, WATCH_FILES);
  expect(run.calls.filter((c) => c.startsWith("qm stop"))).toEqual(STOPPED);
  expect(run.text("mail")).toContain("NOT off");
});
test.each([
  ["data", "echo '80.01 3.00'"], ["metadata", "echo '50.00 80.01'"], ["an unreadable pool", "return 1"], ["a pool without numbers", "echo ' '"],
])("the watch mails root about %s and leaves the machines alone", (_what, lvs) => {
  const run = play("host-watch.sh", "", `${WATCH}lvs() { ${lvs}; }`, WATCH_FILES);
  expect(run).toMatchObject({ code: 1, calls: ["sendmail -i root"] });
  expect(run.text("mail")).toContain("pool");
});
const mails = (run: { calls: string[] }) => run.calls.filter((c) => c === "sendmail -i root").length;
test("the same alarm goes out once an hour, and the machines are stopped each time", () => {
  const broken = `${WATCH}nft() { return 1; }`, again = play("host-watch.sh", "\nmain", broken, WATCH_FILES);
  expect(mails(again)).toBe(1);
  expect(again.calls.filter((c) => c.startsWith("qm stop"))).toEqual([...STOPPED, ...STOPPED]);
  expect(mails(play("host-watch.sh", '\ntouch -d "61 minutes ago" "$mailed".*\nmain', broken, WATCH_FILES))).toBe(2);
});
test.each([
  ["all was well in between", `eval "$(declare -f nft | sed '1s/nft/no_nft/')"; nft() { listing "$@"; }; main; nft() { no_nft; }`],
  ["something else is wrong too", 'has_filter() { return 1; }'],
  ["the first mail did not go out", 'rm -f "$mailed".*'],
])("a second alarm goes out at once when %s", (_what, between) => {
  expect(mails(play("host-watch.sh", `\n${between}\nmain`, `${WATCH}eval "$(declare -f nft | sed '1s/nft/listing/')"; nft() { return 1; }`, WATCH_FILES))).toBe(2);
});
test("a mail that did not go out is not counted as sent", () => {
  expect(mails(play("host-watch.sh", "\nmain", `${WATCH}nft() { return 1; }\nsendmail() { echo "sendmail $*" >> "$at/calls"; return 1; }`, WATCH_FILES))).toBe(2);
});
test("a change to come that is gone within half a minute stops nothing", () => {
  const status = (bad: number) => `${WATCH}pve-firewall() { echo x >> "$at/tries"; if [ "$(grep -c x "$at/tries")" -gt ${bad} ]; then echo 'Status: enabled/running'; else echo 'Status: enabled/running (pending changes)'; fi; }`;
  expect(play("host-watch.sh", "", status(2), WATCH_FILES)).toMatchObject({ code: 0, calls: [] });
  expect(play("host-watch.sh", "", status(3), WATCH_FILES)).toMatchObject({ code: 1 });
});
test("the watch gives every command that asks the host a limit, and one that hangs counts as a no", () => {
  expect(new Set(rows(play("host-watch.sh", "", `${WATCH}nft() { return 1; }`, WATCH_FILES).text("bounded")))).toEqual(new Set(["cmp", "nft", "pve-firewall", "iptables-save", "ip6tables-save", "ebtables-save", "test", "awk", "ip", "lvs", "qm", "sendmail"]));
  for (const hangs of ["cmp", "nft", "pve-firewall", "iptables-save", "awk", "ip", "qm"]) {
    const run = play("host-watch.sh", "", `${WATCH}hangs=${hangs}`, WATCH_FILES);
    expect([hangs, run.code, run.calls.filter((c) => c.startsWith("qm stop"))]).toEqual([hangs, 1, hangs === "qm" ? [] : STOPPED]);
  }
});
// Each of them alone, because in the settings folder any read can hang.
test.each([
  ["whether the host has firewall options of its own", "test -e */host.fw", "do not all reach"], ["the firewall's options", "awk */cluster.fw*", "do not all reach"],
  ["the list of storages", "awk */storage.cfg", "checks each start"], ["whether the start check may run", "test -x */sandbox-start-check.sh", "checks each start"],
  ["a machine's firewall file", `cmp */${W}.fw`, "worker's firewall file"],
])("a look at %s that hangs is no missing file: the watch stops both machines and mails root", (_what, hangs, said) => {
  const run = play("host-watch.sh", "", `${WATCH}hangs='${hangs}'`, WATCH_FILES);
  expect(run.code).toBe(1);
  expect(run.has("hung")).toBe(true);
  expect(run.calls.filter((c) => c.startsWith("qm stop"))).toEqual(STOPPED);
  expect(run.text("mail")).toContain(said);
});
// A process that waits for the settings folder cannot always be killed, and keeps what it writes to open. Here one that is out
// of reach does the same. "sleep" ends after the test does, should nothing end the wait.
test.skipIf(Bun.which("setsid") === null)("a limit also ends the wait for a command that nothing can end, and hands on what others say", () => {
  const at = folder(FILES), ask = (command: string) => bash(["-c", `. '${at}/host-watch.sh'; mailed='${at}/mailed'; said=$(limited 1 ${command} 2>&1); echo "$? $said"`]);
  const start = performance.now();
  expect(ask(`bash -c 'trap "" TERM; echo early; setsid sleep 50; :'`).out).toMatch(/^(124|137) early/);
  expect(performance.now() - start).toBeLessThan(30_000);
  expect(ask(`bash -c 'echo one; echo two >&2; exit 3'`).out).toBe("3 one\ntwo\n");
  expect(readdirSync(at).filter((f) => f.startsWith("mailed"))).toEqual([]);
});
// The files of an older call can still be there, because a look may be ended in the middle and numbers of processes come round
// again. With noclobber, a file that is there cannot be opened for writing, whoever runs the test.
test.each([
  ["a file that is left over", "set -C", "0 new"], ["one that can neither be written nor removed", "set -C; rm() { return 1; }", "125 "], ["no place for the files", 'mailed="$at/none/mailed"', "125 "],
])("a limit hands on what its own command says or fails without a word: %s", (_what, setup, said) => {
  const at = folder(FILES), old = "Status: enabled/running";
  const run = bash(["-c", `at='${at}'; . "$at/host-watch.sh"; mailed="$at/mailed"; echo '${old}' | tee "$mailed.$$.1" > "$mailed.$$.2"; ${setup}\nlimited 5 echo new > "$at/out" 2> "$at/err"; echo "$? $(cat "$at/out")"`]);
  expect(run.out).toBe(`${said}\n`); expect(readFileSync(join(at, "err"), "utf8")).not.toContain(old);
});
test.each([
  ["the firewall's state", `pve-firewall() { echo 'Status: enabled/running'; return 1; }`, "The firewall is off or warns"],
  ...["iptables", "ip6tables", "ebtables"].map((tables) => [`the rules of ${tables}`, `${tables}-save() { cat "$at/saved/${tables}"; return 1; }`, "do not all reach"]),
  ["whether a machine is off", `nft() { return 1; }\neval "$(declare -f qm | sed '1s/qm/real_qm/')"; qm() { real_qm "$@" && [ "$1" != status ]; }`, "is NOT off"],
])("the right words of a command that failed do not count: %s", (_what, setup, said) => {
  const run = play("host-watch.sh", "", WATCH + setup, WATCH_FILES);
  expect(run.code).toBe(1); expect(run.calls.filter((c) => c.startsWith("qm stop"))).toEqual(STOPPED); expect(run.text("mail")).toContain(said);
});
test("a mail program that hangs ends the look, and its mail does not count as sent", () => {
  const run = play("host-watch.sh", "\nmain", `${WATCH}POOL_LIMIT=0; hangs=sendmail`, WATCH_FILES);
  expect(run).toMatchObject({ code: 1, calls: [] }); expect(rows(run.text("hung"))).toEqual(["hung", "hung"]);
});
// A guest that has one of the two numbers by a mistake in host.env, or because Proxmox gave the number of a destroyed machine away.
const GUEST = "boot: order=scsi0\ncores: 2\nhookscript: local:snippets/other.sh\nmemory: 2048\nname: guest\n";
test.each([["worker", W!, G!], ["gateway", G!, W!]])("the watch leaves a machine alone that only has the number of the %s, and says so", (role, id, other) => {
  const run = play("host-watch.sh", "", WATCH, { ...WATCH_FILES, [`${id}.conf`]: GUEST });
  expect(run.code).toBe(1); expect(run.calls.filter((c) => c.startsWith("qm "))).toEqual([`qm stop ${other} --skiplock 1 --timeout 20`, `qm status ${other}`]);
  for (const text of [run.out, run.text("mail")]) { expect(text).toContain(`The machine with the number of the ${role} is not the sandbox's, so it was left as it is`); expect(text).not.toContain("both are off"); expect(text).not.toContain("NOT off"); }
  quiet(run.text("mail"));
});
test.each<[string, string]>([
  ["has the name and no start check", "name: sandbox-worker\nmemory: 2048\n"], ["has the start check and another name", `name: guest\nhookscript: ${VALUES.SNIPPETS}:snippets/sandbox-start-check.sh\n`],
  ["has the name of the other machine", "name: sandbox-gateway\n"], ["shows no settings at all", ""],
])("the watch stops a machine that %s", (_what, conf) => {
  expect(play("host-watch.sh", "", WATCH, { ...WATCH_FILES, [`${W}.conf`]: conf }).calls.filter((c) => c.startsWith("qm stop"))).toEqual(STOPPED);
});
test("start-gateway does not say OK when the gateway does not start", () => {
  expect(play("host-watch.sh", "start-gateway", `${WATCH}eval "$(declare -f qm | sed '1s/qm/real_qm/')"; qm() { [ "$1" != start ] && real_qm "$@"; }`, WATCH_FILES)).toMatchObject({ code: 1, out: "", err: "STOP the gateway did not start\n" });
});
test("the watch says nothing at exactly 80 percent, and a lower limit forces an alert", () => {
  expect(play("host-watch.sh", "", `${WATCH}lvs() { echo '80.00 80.00'; }`, WATCH_FILES)).toMatchObject({ code: 0, calls: [] });
  expect(play("host-watch.sh", "", `${WATCH}POOL_LIMIT=0`, WATCH_FILES)).toMatchObject({ code: 1, calls: ["sendmail -i root"] });
});
test("start-gateway starts the gateway when all is right, with or without a worker", () => {
  for (const files of [WATCH_FILES, without(`firewall/${W}.fw`)]) {
    const run = play("host-watch.sh", "start-gateway", WATCH, files);
    expect(run).toMatchObject({ code: 0, err: "", calls: [`qm start ${G}`] });
    quiet(run.out);
  }
});
test.each(UNSAFE)("start-gateway never starts it when %s", (_what, setup, files) => {
  expect(play("host-watch.sh", "start-gateway", WATCH + setup, files)).toMatchObject({ code: 1, out: "", calls: [] });
});
const TIMED = { ...WATCH_FILES, "units/sandbox-watch.timer": "x" };
test("the timer runs the watch every minute, and only once both machines are finished", () => {
  const run = play("host-watch.sh", "timer-on", WATCH, WATCH_FILES);
  expect(run).toMatchObject({ code: 0, err: "", calls: ["systemctl daemon-reload", "systemctl enable --quiet --now sandbox-watch.timer"] });
  expect(rows(run.text("units/sandbox-watch.timer"))).toEqual(["[Timer]", "OnCalendar=*:*", "AccuracySec=1s", "[Install]", "WantedBy=timers.target"]);
  expect(rows(run.text("units/sandbox-watch.service"))).toContain(`ExecStart=/bin/bash HERE/host-watch.sh`);
  for (const id of [G, W]) for (const gone of [`firewall/${id}.fw`, `${id}.conf`]) expect(play("host-watch.sh", "timer-on", WATCH, without(gone))).toMatchObject({ code: 1, out: "", calls: [] });
  expect(play("host-watch.sh", "timer-off", WATCH, TIMED)).toMatchObject({ code: 0, err: "", out: "OK the timer is off\n", calls: ["systemctl disable --quiet --now sandbox-watch.timer"] });
});
// A look that finds something wrong stops the machines and then mails. Ended in between, it would leave them on and say nothing.
const LOOKS = (state: string, seconds: number) => `${WATCH}systemctl() {
  case "$*" in "is-active --quiet sandbox-watch.timer") return 0 ;; "is-active sandbox-watch.service") if [ "$SECONDS" -lt ${seconds} ]; then echo ${state}; else echo failed; fi; return 3 ;; esac
  echo "systemctl $*" >> "$at/calls"
}
sleep() { SECONDS=$((SECONDS + $1)); }`;
test.each(["activating", "deactivating"])("timer-off waits for a look that is %s, as long as one can take, and never ends it", (state) => {
  const run = play("host-watch.sh", "timer-off", LOOKS(state, 690), TIMED);
  expect(run).toMatchObject({ code: 0, out: "OK the timer is off\n", calls: ["systemctl disable --quiet --now sandbox-watch.timer"] });
  expect(run.err).toBe("A look is under way and may be stopping the machines, so this waits for its end\n");
});
test("timer-off says no when a look does not end, or when systemd does not say how it stands", () => {
  for (const state of ["activating", '""']) {
    const run = play("host-watch.sh", "timer-off", LOOKS(state, 100_000), TIMED);
    expect(run).toMatchObject({ code: 1, out: "", calls: ["systemctl disable --quiet --now sandbox-watch.timer"] });
    expect(run.err).toEndWith("STOP the timer is off, but a look did not end. See whether both machines are off\n");
  }
});
test.each([
  ["the service cannot be written", 'units="$at/gone"', "the service"], ["the timer cannot be written", 'mkdir "$units/sandbox-watch.timer"', "the timer could not"],
  ["systemd does not take it", "systemctl() { [ $1 != enable ]; }", "the timer did not start"], ["systemd does not read it", "systemctl() { [ $1 != daemon-reload ]; }", "the timer did not start"],
])("timer-on says no when %s", (_what, setup, said) => {
  const run = play("host-watch.sh", "timer-on", WATCH + setup, WATCH_FILES);
  expect(run).toMatchObject({ code: 1, out: "" });
  expect(run.err).toContain(`STOP ${said}`);
});
test("timer-off says no when the timer does not stop", () => {
  expect(play("host-watch.sh", "timer-off", `${WATCH}systemctl() { [ "$1" != disable ]; }`, TIMED)).toMatchObject({ code: 1, out: "", err: "STOP the timer did not stop\n" });
  // Its file is gone, and it runs all the same.
  expect(play("host-watch.sh", "timer-off", `${WATCH}systemctl() { [ "$1" = is-active ] && echo active; }`, WATCH_FILES)).toMatchObject({ code: 1, out: "", err: "STOP the timer did not stop\n" });
});
test("timer-off says OK when no timer was ever made, as after a first build that failed", () => {
  expect(play("host-watch.sh", "timer-off", `${WATCH}systemctl() { echo inactive; return 4; }`, WATCH_FILES)).toMatchObject({ code: 0, err: "", out: "OK there is no timer\n" });
});
test.each([["hangs", "hangs=systemctl"], ["fails without a word", "systemctl() { return 1; }"]])("timer-off does not say OK when the timer's file is gone and systemctl %s", (_what, setup) => {
  const run = play("host-watch.sh", "timer-off", WATCH + setup, WATCH_FILES);
  expect(run).toMatchObject({ code: 1, out: "", calls: [], err: "STOP the timer's file is gone, and systemd does not say whether the timer runs\n" });
});
// The check at each start. Proxmox runs start-check.sh with the machine's number and a phase, and a pre-start that fails ends the start.
const hook = (id: string | undefined, phase: string, setup = "", files: Record<string, string> = WATCH_FILES) => play("host-watch.sh", `hook ${id} ${phase}`, WATCH + setup, files);
test.each([["gateway", G], ["worker", W]])("the %s starts when all that filters it is in place, whatever the other machine lacks", (role, id) => {
  const other = role === "gateway" ? W : G;
  const run = hook(id, "pre-start", "", without(`firewall/${other}.fw`));
  expect(run).toMatchObject({ code: 0, err: "", calls: [] });
  quiet(run.out);
});
// One wrong rule is enough here, because start-gateway above asks the same function about all of them.
const UNFILTERED = (role: string, id: string): [string, string, Record<string, string>][] => [
  ...[NOT_SEEN[0]!, NOT_CLOSED[0]!].map(([what, setup, files]): [string, string, Record<string, string>] => [what, setup, { ...WATCH_FILES, ...files }]),
  ["nft fails", "nft() { return 1; }", WATCH_FILES],
  ...WRONG_RULE.slice(0, 1).map(([what, files]): [string, string, Record<string, string>] => [what, "", { ...WATCH_FILES, ...files }]),
  ["the firewall is off", "pve-firewall() { echo 'Status: disabled/running'; }", WATCH_FILES],
  ["the firewall warns", "pve-firewall() { echo x >&2; echo 'Status: enabled/running'; }", WATCH_FILES],
  ["its file is missing", "", without(`firewall/${id}.fw`)],
  ["its file is still the build's", "", { ...WATCH_FILES, [`firewall/${id}.fw`]: FILES[`build-${role}.fw`]! }],
];
test.each([["gateway", G!], ["worker", W!]].flatMap(([role, id]) => UNFILTERED(role!, id!).map(([what, ...rest]) => [role, what, id, ...rest] as [string, string, string, string, Record<string, string>])))("the %s does not start when %s", (_role, _what, id, setup, files) => {
  const run = hook(id, "pre-start", setup, files);
  expect(run).toMatchObject({ code: 1, out: "", calls: [] });
  expect(run.err).toStartWith("STOP ");
  quiet(run.err);
});
test.each([W!, G!].flatMap((id) => OTHER_SETTINGS(id).map(([what, name, files]) => [id, what, name, files] as const)))("when %s %s, only the name of the setting is told", (id, _what, name, files) => {
  expect(hook(id, "pre-start", "", files).err).toBe(`STOP the ${id === W ? "worker" : "gateway"}'s settings are not the finished ones: ${name}. So the ${id === W ? "worker" : "gateway"} stays off\n`);
});
test("what Proxmox changes by itself, a note, a tag and the order of a value stop nothing", () => {
  const text = SETTINGS[`${W}.conf`]!, other = text.replace(/uuid=\S*/, "uuid=1").replace(/vmgenid: .*/, "vmgenid: 2").replace(/meta: .*/, "meta: x").replace("disk-1,", "disk-0,")
    .replace(/BC:24:11:0A:0B:0C(.*)/, "BC:24:11:0D:0E:0F$1").replace(/(net0: [^,]*),([^,]*),(.*)/, "$1,$3,$2") + "description: a%20note\ndigest: 3\nlock: rollback\ntags: x\n";
  expect(other).not.toBe(text);
  expect(hook(W, "pre-start", "", { ...WATCH_FILES, [`${W}.conf`]: other })).toMatchObject({ code: 0, err: "" });
});
const NO_WATCH = `systemctl() { [ "$*" != "is-active --quiet sandbox-watch.timer" ]; }`;
test("the worker does not start while nothing looks at it, except when vm-finish.sh asks", () => {
  expect(hook(W, "pre-start", NO_WATCH)).toMatchObject({ code: 1, out: "", err: expect.stringContaining("timer-on"), calls: [] });
  // Proxmox never names this phase, and no start comes with another one.
  expect(hook(W, "finish", NO_WATCH)).toMatchObject({ code: 0, err: "" });
  expect(hook(W, "finish", "nft() { return 1; }")).toMatchObject({ code: 1, out: "" });
  expect(hook(G, "pre-start", NO_WATCH)).toMatchObject({ code: 0, err: "" });
});
test("start-gateway says so when nothing looks at the gateway yet", () => {
  expect(play("host-watch.sh", "start-gateway", WATCH + NO_WATCH, WATCH_FILES)).toMatchObject({ code: 0, err: "", out: expect.stringContaining("timer-on"), calls: [`qm start ${G}`] });
});
test.each(["post-start", "pre-stop", "post-stop"])("the check does nothing in the phase %s, so a machine can always be stopped", (phase) => {
  for (const id of [G, W]) expect(hook(id, phase, "nft() { return 1; }", { "storage.cfg": "" })).toMatchObject({ code: 0, out: "", err: "", calls: [] });
});
test.each([
  ["the number of another machine", "100", "pre-start"], ["a number that begins alike", `${W}1`, "pre-start"], ["another machine's stop", "100", "post-stop"],
  ["an unknown phase", W!, "pre-other"], ["no phase", W!, ""], ["no number", "", "pre-start"], ["more than the two", W!, "pre-start x"],
])("the check refuses %s", (_what, id, phase) => {
  const run = hook(id, phase);
  expect(run.code).not.toBe(0);
  expect(run).toMatchObject({ out: "", calls: [] });
});
// The file itself, as Proxmox starts it, with the folder of the scripts moved to the test's own.
function startCheck(watch: string, limit = "60", env: Record<string, string> = {}) {
  const at = folder({ "host-watch.sh": watch });
  const text = FILES["start-check.sh"]!;
  expect(text).toContain("timeout 60 /bin/bash /root/sandbox/host-watch.sh");
  writeFileSync(join(at, "start-check.sh"), text.replace("/root/sandbox", at).replace("timeout 60", `timeout ${limit}`));
  return bash([`${at}/start-check.sh`, "902", "pre-start"], "", env);
}
test("start-check.sh hands the number and the phase on, and gives the answer back", () => {
  expect(startCheck('echo "$*"; exit 0')).toEqual({ code: 0, out: "hook 902 pre-start\n", err: "" });
  expect(startCheck("exit 1").code).toBe(1);
});
test("start-check.sh hands nothing of the caller's environment on", () => {
  expect(startCheck('echo "${PLANTED:-none} ${POOL_LIMIT:-none} $PATH"', "60", { PLANTED: "x", POOL_LIMIT: "0" }).out).toBe("none none /usr/sbin:/usr/bin:/sbin:/bin\n");
});
test("start-check.sh refuses when the scripts are gone or do not answer in time", () => {
  expect(startCheck("sleep 30", "1").code).toBe(124);
  const at = folder();
  writeFileSync(join(at, "start-check.sh"), FILES["start-check.sh"]!.replace("/root/sandbox", `${at}/gone`));
  expect(bash([`${at}/start-check.sh`, "902", "pre-start"]).code).not.toBe(0);
});
test.each(["host-watch.sh", "vm-build.sh", "vm-finish.sh"])("%s asks every command for plain English", (script) => {
  const at = folder(FILES);
  expect(bash(["-c", `export LC_ALL=POSIX; . '${at}/${script}'; sh -c 'echo "$LC_ALL"'`])).toEqual({ code: 0, out: "C\n", err: "" });
});
test("host-watch refuses other arguments", () => {
  for (const args of ["stop", "start-gateway x", "hook", `hook ${W}`]) expect(play("host-watch.sh", args, WATCH, WATCH_FILES)).toMatchObject({ code: 2, out: "", calls: [] });
});
