import { readFileSync } from "node:fs";
import { Lease } from "./lease";
import { RULES } from "./rules";
import { SERVER, brokerFetch, controlFetch, type CredentialKind } from "./server";

// Written by gateway-setup.sh: {"listen":"...","port":8787,"kind":"api-key","builtAt":"<UTC time>"}
const config = JSON.parse(readFileSync("/etc/sandbox-broker/config.json", "utf8")) as { listen: string; port: number; kind: CredentialKind; builtAt: string };
const secret = readFileSync("/etc/sandbox-broker/credential", "utf8").trim();
const builtAt = Date.parse(config.builtAt);
// Without an address Bun would listen on every card, the home network's included.
if (!config.listen || Number.isNaN(builtAt) || (config.kind !== "api-key" && config.kind !== "subscription")) throw new Error("the gateway's config is not usable");
if (config.kind === "subscription" && RULES.oauthBeta === "") throw new Error("subscription mode needs oauthBeta in rules.json");

const lease = new Lease();
const log = (entry: object) => console.log(JSON.stringify(entry));
Bun.serve({ ...SERVER, hostname: config.listen, port: config.port, maxRequestBodySize: RULES.maxBodyBytes,
  fetch: brokerFetch({ rules: RULES, lease, upstream: "https://api.anthropic.com", kind: config.kind, secret, log }) });
Bun.serve({ ...SERVER, unix: "/run/sandbox-broker/control.sock",
  fetch: controlFetch(lease, { kind: config.kind, ageDays: () => Math.floor((Date.now() - builtAt) / 86_400_000) }) });
setInterval(() => lease.tick(), 1000);
