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
  return template.replace(/@([A-Z][A-Z0-9_]*)@/g, (_, name: string) => {
    if (!Object.hasOwn(values, name)) throw new Error(`${name} has no value`);
    return checked(name, values[name]!);
  });
}
function checked(name: string, value: string): string {
  // The value stays out of the message, because it can be an address.
  if (!allowed(name, value)) throw new Error(`${name} has a value that is not allowed`);
  return value;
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
  for (const [name, value] of Object.entries(values)) checked(name, value);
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
