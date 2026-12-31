// Fills the host's own values into the templates and scripts of this folder.
//   bun render.ts <host.env> <new folder>
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { isIPv4 } from "node:net";
import { join } from "node:path";
import { parseEnv } from "node:util";
import { isDevice } from "../broker/probe";

// The end of a name says what its value has to look like. A whole network in place of the workstation's address, or
// 0.0.0.0, would open a rule to everybody.
function allowed(name: string, value: string): boolean {
  if (/_IP$|^(ROUTER|WORKSTATION|RESOLVER)$/.test(name)) return isIPv4(value) && value !== "0.0.0.0";
  if (name === "PROBE_HOST") return isDevice(value);
  // Empty, or one card, whose name has 15 characters at most.
  if (name === "ROUTER_CARD") return /^([A-Za-z0-9][A-Za-z0-9._-]{0,14})?$/.test(value);
  if (/_(ID|PORT|PREFIX|TAG|GB)$/.test(name)) return /^[1-9][0-9]{0,8}$/.test(value);
  return /^[A-Za-z0-9._:/-]{1,64}$/.test(value);
}

export function render(template: string, values: Record<string, string>): string {
  return template.replace(/@([A-Z][A-Z0-9_]*)@/g, (_, name: string) => valueOf(values, name));
}
function valueOf(values: Record<string, string>, name: string): string {
  if (!Object.hasOwn(values, name)) throw new Error(`${name} has no value`);
  // The value stays out of the message, because it can be an address.
  if (!allowed(name, values[name]!)) throw new Error(`${name} has a value that is not allowed`);
  return values[name]!;
}

// The gateway's probe shows its own firewall only when nothing else could stop the call. A router on the way could, so the
// device has to stand in the home network, and it may be none of the machines that the firewall files name.
// In the sandbox network, the call would leave by the gateway's sandbox card, where nobody answers.
// ../image/gateway-setup.sh has the same checks, without BUILD_IP, which gateway.env does not hold.
function needProbeInHome(values: Record<string, string>): void {
  const [probe, gateway, build, workstation] = ["PROBE_HOST", "GATEWAY_HOME_IP", "BUILD_IP", "WORKSTATION"].map((name) => valueOf(values, name)) as [string, string, string, string];
  const number = (address: string) => address.split(".").reduce((sum, part) => sum * 256 + Number(part), 0);
  // The first address of a network is its own, and the last one is everybody's.
  const size = 2 ** (32 - Number(valueOf(values, "HOME_PREFIX"))), place = number(probe) % size;
  const isIn = (address: string, length: number) => Math.floor(number(probe) / length) === Math.floor(number(address) / length);
  if (!isIn(gateway, size) || place === 0 || place === size - 1 || [gateway, build, workstation].includes(probe)) throw new Error("PROBE_HOST is not another device in the home network");
  if (isIn(valueOf(values, "GATEWAY_SBX_IP"), 2 ** (32 - Number(valueOf(values, "SBX_PREFIX"))))) throw new Error("PROBE_HOST lies in the sandbox network");
}

export function readValues(text: string): Record<string, string> {
  const names = [...text.matchAll(/^\s*([A-Za-z0-9_]+)\s*=/gm)].map((m) => m[1]!);
  const twice = names.find((name, i) => names.indexOf(name) !== i);
  if (twice !== undefined) throw new Error(`${twice} is there twice`);
  return parseEnv(text) as Record<string, string>;
}

// Everything the host gets, by file name. The two machines are built at different addresses.
export function renderAll(values: Record<string, string>): Record<string, string> {
  // Also the ones that no file holds. PROBE_HOST is only here to be copied into gateway.env.
  for (const name of Object.keys(values)) valueOf(values, name);
  needProbeInHome(values);
  const read = (name: string) => readFileSync(join(import.meta.dir, name), "utf8");
  const files: Record<string, string> = { "pins.env": read("../image/pins.env") };
  for (const name of readdirSync(import.meta.dir)) {
    if (name.endsWith(".sh") || name.endsWith(".tmpl")) files[name.replace(/\.tmpl$/, "")] = render(read(name), values);
  }
  delete files["build.fw"];
  files["build-worker.fw"] = render(read("build.fw.tmpl"), values);
  files["build-gateway.fw"] = render(read("build.fw.tmpl"), { ...values, BUILD_IP: values.GATEWAY_HOME_IP! });
  return files;
}

if (import.meta.main) {
  const [env, out, ...more] = process.argv.slice(2);
  if (env === undefined || out === undefined || more.length > 0) {
    console.error("usage: bun render.ts <host.env> <new folder>");
    process.exit(2);
  }
  try {
    const files = renderAll(readValues(readFileSync(env, "utf8")));
    mkdirSync(out);   // fails when it exists, so no old file can stay among the new ones
    for (const [name, text] of Object.entries(files)) writeFileSync(join(out, name), text);
  } catch (error) {
    console.error(`STOP ${(error as Error).message}`);
    process.exit(1);
  }
}
