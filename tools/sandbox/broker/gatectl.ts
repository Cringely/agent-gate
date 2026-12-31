// The only command the runner's SSH key can start on the gateway. What the runner asked for arrives in
// SSH_ORIGINAL_COMMAND. It is compared with five fixed words and never reaches a shell.
// Prints one line of JSON. Exits 0 when it was done, 2 when it was refused and 1 when something broke.
import { readFileSync } from "node:fs";
import { isDevice, tcpProbe } from "./probe";
import type { ProbeTarget } from "./server";

const COMMANDS = ["open", "close", "status", "log", "probe"] as const;
const SOCKET = "/run/sandbox-broker/control.sock";
const MAX_INPUT = 1024;

export function parseGatectl(command: string | undefined): (typeof COMMANDS)[number] | null {
  return COMMANDS.find((word) => word === command) ?? null;
}

// Written by gateway-setup.sh: {"host":"<home device>","port":443}. main.ts puts the same pair into the status, so that
// the runner can tell whether the probe calls the device that it means.
export function probeTarget(file = "/etc/sandbox-broker/probe.json"): ProbeTarget {
  const { host, port } = JSON.parse(readFileSync(file, "utf8"));
  if (!isDevice(host)) throw new Error("the probe's host is not the address of one device");
  return { host, port };
}

function finish(answer: object, exit: 0 | 1 | 2): never {
  console.log(JSON.stringify(answer));
  process.exit(exit);
}

async function input(): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    chunks.push(chunk);
    size += chunk.length;
    if (size > MAX_INPUT) finish({ error: "bad-request" }, 2);
  }
  return Buffer.concat(chunks);
}

async function main(): Promise<never> {
  const command = parseGatectl(process.env.SSH_ORIGINAL_COMMAND);
  if (command === null) finish({ error: "unknown" }, 2);
  if (command === "probe") {
    try {
      const { host, port } = probeTarget();
      finish({ probe: await tcpProbe(host, port) }, 0);
    } catch {
      finish({ error: "probe" }, 1);
    }
  }
  const body = command === "open" ? await input() : undefined;
  try {
    const res = await fetch(`http://x/${command}`, { method: command === "status" || command === "log" ? "GET" : "POST", unix: SOCKET, body });
    finish(await res.json() as object, res.ok ? 0 : 2);
  } catch {
    finish({ error: "broker" }, 1);
  }
}

if (import.meta.main) await main();
