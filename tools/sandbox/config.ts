// The runner's one config file, and the values it reads from files that other tools own. Everything that is wrong
// refuses with the same code. What is wrong with which key is not said, because a value can be a private name.
import { closeSync, fstatSync, openSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { isDevice } from "./broker/probe";
import { RULES } from "./broker/rules";
import { SandboxRefusal } from "./errors";
import { hasHiddenCharacter } from "./gate/gate";
import { checkOutsideCheckout } from "./guard";
import { hasRepeatedKey, isRecord } from "./json";

const CREDENTIAL_KINDS = ["api-key", "subscription"] as const;
export type CredentialKind = (typeof CREDENTIAL_KINDS)[number];

const REPO = "Cringely/agent-harness-core";
const MAX_FILE_BYTES = 65_536;
// What a job may need beside the agent and the check: unpacking, installing, taking the patch and putting back the check files.
export const INSTALL_AND_PATCH_SECONDS = 1200;
// From "claude --help" of 2.1.358, the version in image/pins.env. The client only warns about another word and takes its default.
const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
const SHORTEST_AGENT_SECONDS = 300;

type Check<T> = (value: unknown) => T;
type Shape = Record<string, Check<unknown>>;
type Checked<S extends Shape> = { [K in keyof S]: ReturnType<S[K]> };

function no(): never {
  throw new SandboxRefusal("config-invalid");
}
// An object with exactly these keys, each checked by its own rule.
const object = <S extends Shape>(shape: S): Check<Checked<S>> => (value) => {
  if (!isRecord(value) || !Object.keys(value).every((key) => Object.hasOwn(shape, key))) return no();
  return Object.fromEntries(Object.entries(shape).map(([key, check]) => [key, check(value[key])])) as Checked<S>;
};
const oneOf = <T>(...allowed: readonly T[]): Check<T> => (value) => (allowed.includes(value as T) ? (value as T) : no());
const whole = (min: number, max: number): Check<number> => (value) =>
  Number.isSafeInteger(value) && (value as number) >= min && (value as number) <= max ? (value as number) : no();
const text = (accepts: (value: string) => boolean = () => true): Check<string> => (value) =>
  typeof value === "string" && value !== "" && value === value.trim() && !/[\t\n]/.test(value) && !hasHiddenCharacter(value) && accepts(value) ? value : no();
const matching = (pattern: RegExp) => text((value) => pattern.test(value));
const list = <T>(check: Check<T>): Check<T[]> => (value) => (Array.isArray(value) && value.length > 0 ? value.map(check) : no());

const path = text((value) => isAbsolute(value) && !value.includes('"'));
// These go between quotes into the ssh config that remote.ts writes. ssh replaces % and ${...} in them, and on Linux it
// hands the program and the state folder to a shell, which replaces $ and ` too. A backslash can be an escape for both, so
// only Windows may have one, where remote.ts writes a slash for it.
const sshPath = text((value) => isAbsolute(value) && !/["%$`]/.test(value) && (process.platform === "win32" || !value.includes("\\")));
// A name or an address. It may not begin with a hyphen, which ssh would read as an option.
const host = matching(/^[A-Za-z0-9][A-Za-z0-9.:-]*$/);
// Only https, a host and a port. The Proxmox token is sent there, and a login part would hide the real host.
const address = text((value) => value.startsWith("https://") && !/[\/\\?#@\s]/.test(value.slice(8)) && URL.canParse(value));

const parseShape = object({
  version: oneOf(1 as const),
  repo: oneOf(REPO),
  credentialKind: oneOf<CredentialKind>(...CREDENTIAL_KINDS),
  agent: object({ model: text((value) => Object.hasOwn(RULES.models, value)), effort: oneOf(...EFFORTS), maxTurns: whole(1, Number.MAX_SAFE_INTEGER) }),
  proxmox: object({
    url: address,
    node: matching(/^[A-Za-z0-9][A-Za-z0-9-]*$/),
    vmid: whole(100, 999_999_999),
    // Goes into a header in front of "=" and the secret.
    tokenId: matching(/^[^\s@!=]+@[^\s@!=]+![^\s@!=]+$/),
    caFile: path,
    secretCommand: list(text()),
  }),
  ssh: object({ program: sshPath, gateway: host, worker: host, keyFile: sshPath, knownHostsFile: sshPath }),
  probe: object({ host: text(isDevice), port: whole(1, 65_535) }),
  // The first four are the lease, and broker/lease.ts holds the same limits for them.
  limits: object({
    leaseMinutes: whole(1, 1440),
    budgetUsd: (value) => (typeof value === "number" && value > 0 && value <= 100 ? value : no()),
    maxInFlight: whole(1, 16),
    maxFailures: whole(1, 100),
    maxFailedRuns: whole(1, 10),
    checkSeconds: whole(60, 7200),
  }),
  paths: object({ stateDir: sshPath, publishHome: path }),
});
export type SandboxConfig = ReturnType<typeof parseShape>;

export interface Borrowed { owner: { gitName: string; gitEmail: string; ghUser: string }; toolClone: string; termsFile: string; hubConfig: string; maxDiffBytes: number; requiredChecks: string[]; botUserId: number }

function parseJson(raw: string): unknown {
  try {
    const value: unknown = JSON.parse(raw);
    // In here because it walks the value, and nesting deep enough overflows the stack.
    if (!hasRepeatedKey(raw, value)) return value;
  } catch {}
  return no();
}

export function parseConfig(raw: string): SandboxConfig {
  const config = parseShape(parseJson(raw));
  return agentSeconds(config.limits) < SHORTEST_AGENT_SECONDS ? no() : config;
}

// The agent's own share of the lease. The task's check runs before and after it.
export function agentSeconds(limits: SandboxConfig["limits"]): number {
  return limits.leaseMinutes * 60 - 2 * limits.checkSeconds - INSTALL_AND_PATCH_SECONDS;
}

// Size and kind are read from the open file, so it cannot be swapped between the check and the read.
function readPrivate(file: string): string {
  const place = checkOutsideCheckout(file, "file");
  if (!place.ok) return no();
  try {
    const fd = openSync(place.real, "r");
    try {
      const stat = fstatSync(fd);
      if (stat.isFile() && stat.size <= MAX_FILE_BYTES) return new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(fd));
    } finally {
      closeSync(fd);
    }
  } catch {}
  return no();
}

export function loadConfig(path: string): SandboxConfig {
  const config = parseConfig(readPrivate(path));
  // It opens the worker as root and the gateway's five commands, so one git add in a checkout must not be able to publish it.
  return checkOutsideCheckout(config.ssh.keyFile, "file").ok ? config : no();
}

// The one entry that carries this name in any letter case, as the tools that own the files look it up. Two are refused.
function only<T>(entries: readonly [string, T][], name: string): T {
  const found = entries.filter(([key]) => key.toLowerCase() === name.toLowerCase());
  return found.length === 1 ? found[0]![1] : no();
}
const record: Check<Record<string, unknown>> = (value) => (isRecord(value) ? value : no());

// Only what the runner uses is checked. The rest of both files is for the tools that own them, tools/publish/config.ts
// and tools/pr-review/hub-config.ts in agent-harness-core.
export function readBorrowed(config: SandboxConfig): Borrowed {
  const publish = record(parseJson(readPrivate(join(config.paths.publishHome, "config.json"))));
  const owner = record(only(Object.entries(record(publish.owners)), config.repo.split("/")[0]!));
  const reviewer = record(only(Object.entries(record(publish.reviewers)), config.repo));
  const hubConfig = path(reviewer.policyFile);

  const hub = record(parseJson(readPrivate(hubConfig)));
  if (hub.version !== 1) return no();
  const entry = only(list(record)(hub.repos).map((repo) => [text()(repo.repo), repo]), config.repo);
  const apps = record(hub.apps), app = text((name) => Object.hasOwn(apps, name))(entry.app);
  return {
    owner: {
      gitName: text()(owner.gitName),
      gitEmail: matching(/^[^\s@]+@[^\s@]+$/)(owner.gitEmail),
      // A login as GitHub allows them. gh gets it as an argument and git's credential helper as a variable.
      ghUser: matching(/^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/)(owner.ghUser),
    },
    toolClone: path(reviewer.checkout),
    termsFile: path(reviewer.termsFile),
    hubConfig,
    maxDiffBytes: whole(1, Number.MAX_SAFE_INTEGER)(entry.maxDiffBytes),
    requiredChecks: list(record)(entry.requiredChecks).map((check) => text()(check.name)),
    botUserId: whole(1, Number.MAX_SAFE_INTEGER)(record(apps[app]).botUserId),
  };
}
