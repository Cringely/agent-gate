import { readFileSync } from "node:fs";
import { probeTarget } from "./gatectl";
import { Lease } from "./lease";
import { RunLog } from "./log";
import { RULES } from "./rules";
import { SERVER, brokerFetch, controlFetch, parseConfig } from "./server";

// Written by gateway-setup.sh: {"listen":"...","port":8787,"kind":"api-key","builtAt":"<UTC time>","files":"<hash>"}
const config = parseConfig(JSON.parse(readFileSync("/etc/sandbox-broker/config.json", "utf8")), RULES);
const secret = readFileSync("/etc/sandbox-broker/credential", "utf8").trim();

const runLog = new RunLog((line) => console.log(JSON.stringify(line)));
const lease = new Lease(undefined, (line) => runLog.add({ at: new Date().toISOString(), ...line }));
Bun.serve({ ...SERVER, hostname: config.listen, port: config.port, maxRequestBodySize: RULES.maxBodyBytes,
  fetch: brokerFetch({ rules: RULES, lease, upstream: "https://api.anthropic.com", kind: config.kind, secret, log: (line) => runLog.add(line) }) });
Bun.serve({ ...SERVER, unix: "/run/sandbox-broker/control.sock",
  fetch: controlFetch(lease, { kind: config.kind, ageDays: () => Math.floor((Date.now() - config.builtAt) / 86_400_000), files: config.files, probe: () => probeTarget(), log: () => runLog.ofLastRun() }) });
setInterval(() => lease.tick(), 1000);
