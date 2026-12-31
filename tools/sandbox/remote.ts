// Talks to the gateway and the worker through the ssh program, in fixed words only. What comes back is untrusted: it is
// compared with the few answers that make sense, and no text of it goes into an error.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { LeaseStatus, OpenArgs } from "./broker/lease";
import { LINE_CODES, REQUEST_ID, type LeaseLine, type RequestLine, type RunLines } from "./broker/log";
import { isDevice, type ProbeWord } from "./broker/probe";
import { RULES } from "./broker/rules";
import type { CredentialKind, SandboxConfig } from "./config";
import { SandboxError, SandboxRefusal } from "./errors";
import { childEnv } from "./guard";
import { hasShape, isWhole, parseStrict, type Test } from "./json";
import { runBounded, type ProcEnd } from "./proc";

export type WorkerFile = "status.json" | "patch.diff" | "report.txt" | "check.log" | RecordName;
// What only somebody who looks into the run later wants.
export type RecordName = "stream.jsonl" | "agent.err";
export interface GatewayStatus extends LeaseStatus { gatewayAgeDays: number; kind: CredentialKind; files: string; probe: { host: string; port: number } }
export interface Remote {
  openLease(args: OpenArgs): Promise<LeaseStatus>;
  closeLease(): Promise<LeaseStatus>;
  leaseStatus(): Promise<GatewayStatus>;
  runLog(): Promise<RunLines>;   // the broker's lines about the run of its last lease, whichever that was
  probeGateway(): Promise<ProbeWord>;
  probeWorker(): Promise<ProbeWord>;
  probeBroker(): Promise<ProbeWord>;   // from the worker
  workerFiles(): Promise<string>;   // one hash over the files on image/worker.files, as the machine was built
  waitForWorker(timeoutMs: number): Promise<void>;   // after a reset, so a worker with a finished job is an error
  put(name: "base.tar" | "task.json" | "feedback.txt", bytes: Uint8Array): Promise<void>;
  startJob(): Promise<void>;
  jobDone(): Promise<boolean>;
  get(name: WorkerFile, maxBytes: number): Promise<Uint8Array | null>;   // null when over the limit or missing
}

const GATEWAY = "sandbox-gateway", WORKER = "sandbox-worker", SBX = "/opt/sandbox/sbx";
const SMALL_LIMIT_MS = 15_000, FILE_LIMIT_MS = 120_000, WAIT_BETWEEN_TRIES_MS = 1000;
const SMALL_ANSWER_BYTES = 65_536;
// A reset waits for these, so they get less time than the files that decide the run.
const RECORD_LIMIT_MS = 30_000, MAX_LOG_BYTES = 8 * 1_048_576;

const oneOf = (...allowed: readonly unknown[]): Test => (value) => allowed.includes(value);
const REASONS = ["never-opened", "runner", "deadline", "budget", "failures", "server-tool"];
const LEASE = {
  state: oneOf("closed", "open"),
  run: (value) => value === null || (typeof value === "string" && /^[0-9a-f]{12}$/.test(value)),
  reason: oneOf(null, ...REASONS),
  cutOff: oneOf(true, false),
  succeeded: isWhole, refused: isWhole, errors: isWhole,
  spentMicroUsd: (value) => Number.isFinite(value) && (value as number) >= 0,   // a price can be a fraction of one
  minutesLeft: isWhole,
} satisfies Record<keyof LeaseStatus, Test>;
const PROBE = {
  host: isDevice,
  port: (value) => isWhole(value) && (value as number) >= 1 && (value as number) <= 65_535,
} satisfies Record<keyof GatewayStatus["probe"], Test>;
// An age below zero means that the gateway's clock is wrong. Taken as it is, it would pass every limit on the age.
const GATEWAY_STATUS = { ...LEASE, gatewayAgeDays: isWhole, kind: oneOf("api-key", "subscription"), files: (value) => typeof value === "string" && /^[0-9a-f]{64}$/.test(value), probe: (value) => hasShape(value, PROBE) } satisfies Record<keyof GatewayStatus, Test>;
const matches = (pattern: RegExp): Test => (value) => typeof value === "string" && pattern.test(value);
const orNull = (test: Test): Test => (value) => value === null || test(value);
const RUN = matches(/^[0-9a-f]{12}$/), TIME = matches(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
// A gateway that was taken over can answer anything, so every word is one of a list, and only the numbers and the request id are its own.
const LEASE_LINE = { at: TIME, run: RUN, lease: oneOf("open", "end"), reason: oneOf(null, ...REASONS), microUsd: isWhole } satisfies Record<keyof LeaseLine, Test>;
const REQUEST_LINE = {
  at: TIME, run: RUN, path: oneOf("other", ...RULES.endpoints.map((e) => e.path)), model: oneOf(null, ...Object.keys(RULES.models)), status: isWhole, code: oneOf(...LINE_CODES), bytes: isWhole, microUsd: isWhole,
  sent: oneOf(true, false), requestId: orNull(matches(REQUEST_ID)),
} satisfies Record<keyof RequestLine, Test>;
const RUN_LINES = {
  run: orNull(RUN), left: isWhole,
  lines: (value) => Array.isArray(value) && value.every((line) => hasShape(line, LEASE_LINE) || hasShape(line, REQUEST_LINE)),
} satisfies Record<keyof RunLines, Test>;
const PROBE_WORDS = ["answered", "refused", "blocked"] as const satisfies readonly ProbeWord[];

// config.ts refuses the characters that ssh or a shell would read as more than a part of a path, except the backslash on
// Windows. ssh takes it as an escape in some places, and Windows takes a slash as well.
const quoted = (path: string) => `"${process.platform === "win32" ? path.replaceAll("\\", "/") : path}"`;

// file is where this text will lie, because the way to the worker starts ssh a second time with the same file. ssh keeps
// the first value it reads for an option, so nothing here can be undone further down.
export function sshConfigText(c: SandboxConfig["ssh"], file: string): string {
  return `Host ${GATEWAY}
  HostName ${c.gateway}
  User gate
  HostKeyAlias ${GATEWAY}
Host ${WORKER}
  HostName ${c.worker}
  User root
  HostKeyAlias ${WORKER}
  ProxyCommand ${quoted(c.program)} -F ${quoted(file)} -W %h:%p ${GATEWAY}
Host *
  IdentityFile ${quoted(c.keyFile)}
  IdentitiesOnly yes
  IdentityAgent none
  ForwardAgent no
  BatchMode yes
  StrictHostKeyChecking yes
  UserKnownHostsFile ${quoted(c.knownHostsFile)}
  PermitLocalCommand no
  ConnectTimeout 10
  ServerAliveInterval 15
  ServerAliveCountMax 2
`;
}

export function openRemote(c: SandboxConfig, run: typeof runBounded = runBounded): Remote {
  const file = join(c.paths.stateDir, "ssh_config");

  async function call(host: string, words: string, { stdin, timeoutMs = SMALL_LIMIT_MS, maxBytes = SMALL_ANSWER_BYTES }: { stdin?: Uint8Array; timeoutMs?: number; maxBytes?: number } = {}): Promise<ProcEnd> {
    const text = sshConfigText(c.ssh, file);
    let found: string | null = null;
    try { found = readFileSync(file, "utf8"); } catch {}
    // Only when it differs, so that a lease can still be closed when the folder can only be read by then.
    if (found !== text) try {
      writeFileSync(file, text);
    } catch (error) {
      throw new SandboxError("internal", `the ssh config cannot be written: ${(error as { code?: unknown }).code}`);
    }
    return run([c.ssh.program, "-F", file, host, words], { cwd: c.paths.stateDir, env: childEnv(process.env), stdin, timeoutMs, maxBytes });
  }
  const broke = (host: string, words: string, end: ProcEnd) =>
    new SandboxError(host === GATEWAY ? "gateway-down" : "worker-down", `${words}: no usable answer, ${end.failure ?? `exit ${end.code}`}`);

  // broker/gatectl.ts prints one JSON object and ends with 0 when it was done, 2 when it was refused.
  async function askGateway(word: "open" | "close" | "status" | "probe" | "log", shape: Record<string, Test>, args?: OpenArgs, limits: { timeoutMs?: number; maxBytes?: number } = {}): Promise<unknown> {
    const end = await call(GATEWAY, word, { stdin: args && new TextEncoder().encode(JSON.stringify(args)), ...limits });
    let answer: unknown;
    try { answer = parseStrict(end.stdout); } catch {}
    if (end.code === 0 && hasShape(answer, shape)) return answer;
    if (end.code === 2 && hasShape(answer, { error: oneOf("already-open") })) throw new SandboxRefusal("lease-open");
    // The gateway has limits of its own, and these settings are over them.
    if (end.code === 2 && hasShape(answer, { error: oneOf("bad-request") })) throw new SandboxRefusal("config-invalid");
    throw broke(GATEWAY, word, end);
  }

  async function askWorker<T extends string>(word: "probe" | "probe broker" | "done", allowed: readonly T[], timeoutMs?: number): Promise<T> {
    const end = await call(WORKER, `${SBX} ${word}`, { timeoutMs });
    const answer = end.code === 0 ? allowed.find((one) => Buffer.from(`${one}\n`).equals(end.stdout)) : undefined;
    if (answer === undefined) throw broke(WORKER, word, end);
    return answer;
  }
  async function tellWorker(words: string, options?: Parameters<typeof call>[2]): Promise<void> {
    const end = await call(WORKER, `${SBX} ${words}`, options);
    if (end.code !== 0) throw broke(WORKER, words, end);
  }

  return {
    openLease: async (args) => (await askGateway("open", LEASE, args)) as LeaseStatus,
    closeLease: async () => (await askGateway("close", LEASE)) as LeaseStatus,
    leaseStatus: async () => (await askGateway("status", GATEWAY_STATUS)) as GatewayStatus,
    async runLog() {
      const answer = (await askGateway("log", RUN_LINES, undefined, { timeoutMs: RECORD_LIMIT_MS, maxBytes: MAX_LOG_BYTES })) as RunLines;
      if (answer.lines.some((line) => line.run !== answer.run)) throw new SandboxError("gateway-down", "log: a line about another run");
      return answer;
    },
    probeGateway: async () => ((await askGateway("probe", { probe: oneOf(...PROBE_WORDS) })) as { probe: ProbeWord }).probe,
    probeWorker: () => askWorker("probe", PROBE_WORDS),
    probeBroker: () => askWorker("probe broker", PROBE_WORDS),
    async workerFiles() {
      const end = await call(WORKER, `${SBX} files`), text = new TextDecoder().decode(end.stdout);
      if (end.code !== 0 || !/^[0-9a-f]{64}\n$/.test(text)) throw broke(WORKER, "files", end);
      return text.trimEnd();
    },
    async waitForWorker(timeoutMs) {
      for (const end = performance.now() + timeoutMs; ; ) {
        try {
          if ((await askWorker("done", ["yes", "no"], Math.min(SMALL_LIMIT_MS, end - performance.now()))) === "no") return;
          // Its result would be read as this run's.
          throw new SandboxError("reset-failed", "the worker says that a job is done before one was started");
        } catch (error) {
          if (!(error instanceof SandboxError) || error.code !== "worker-down" || performance.now() + WAIT_BETWEEN_TRIES_MS >= end) throw error;
        }
        await Bun.sleep(WAIT_BETWEEN_TRIES_MS);
      }
    },
    put: (name, bytes) => tellWorker(`put ${name}`, { stdin: bytes, timeoutMs: FILE_LIMIT_MS }),
    startJob: () => tellWorker("start"),
    jobDone: async () => (await askWorker("done", ["yes", "no"])) === "yes",
    async get(name, maxBytes) {
      const words = `get ${name}`, end = await call(WORKER, `${SBX} ${words}`, { timeoutMs: name === "stream.jsonl" || name === "agent.err" ? RECORD_LIMIT_MS : FILE_LIMIT_MS, maxBytes });
      // 1 is what the worker's script ends with when the file is missing. ssh's own failures end with 255.
      if (end.failure === "output" || end.code === 1) return null;
      if (end.code !== 0) throw broke(WORKER, words, end);
      return end.stdout;
    },
  };
}
