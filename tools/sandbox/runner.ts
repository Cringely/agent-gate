// The commands of one run: start it, collect its result, say how it stands and give it up. The store holds what a crash
// must not lose, so each step that matters is written down before or right after it. What the worker wrote goes to the
// run's folder for the operator, and only numbers and fixed words come back from here.
import { randomBytes } from "node:crypto";
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import { join, posix } from "node:path";
import type { LeaseStatus } from "./broker/lease";
import type { ProbeWord } from "./broker/probe";
import type { Code } from "./codes";
import { INSTALL_AND_PATCH_SECONDS, agentSeconds, type Borrowed, type SandboxConfig } from "./config";
import { SandboxError, SandboxRefusal } from "./errors";
import { checkCommit, hasHiddenCharacter, showHidden, stripHidden } from "./gate/gate";
import type { PullAt } from "./feedback";
import { filesHash } from "./files";
import { childEnv, containsTerm, holdsToken, loadTerms, searched } from "./guard";
import { hasRepeatedKey, hasShape, type Test } from "./json";
import type { CoordinatorLine } from "./line";
import { runBounded } from "./proc";
import type { Proxmox } from "./proxmox";
import type { RecordName, Remote, WorkerFile } from "./remote";
import { decide } from "./states";
import type { PullRecord, RunRecord, Store } from "./store";
import { parseJobStatus, verdict } from "./verdict";

export interface Task { id: string; title: string; why: string; prompt: string; check: { command: string[]; files: string[] }; closes: number[] }
export interface Export { gitDir: string; base: string; onto: string; tar: Uint8Array; files: string[] }
export interface RepoSource { export(branch: string | null): Promise<Export> }   // null: the default branch
export interface Deps { config: SandboxConfig; borrowed: Borrowed; store: Store; proxmox: Pick<Proxmox, "needUnlocked" | "rollback" | "start" | "stop">; remote: Remote; repo: RepoSource; homeProbe: () => Promise<ProbeWord>; feedback: (at: PullAt) => Promise<Uint8Array>; checkTexts: (texts: string[], named: string[]) => Promise<void>; runDir: (run: string) => string }

const MAX_GATEWAY_AGE_DAYS = 35;
const WORKER_START_LIMIT_MS = 180_000;
const MB = 1_048_576;
// Up to this size image/sbx sends a whole record. Of a longer one it sends the two ends, with one byte more than this.
const RECORD_BYTES = 32_000_000;

// From agent-harness-core's tools/pr-review/premerge.ts at 69bccf89127916a7d2ab094b197104388307d6c0.
// GitHub's closing keywords followed by an issue reference: #N, owner/repo#N, or an issues or pull
// URL. Matched anywhere, as a substring, so prose like "this closed #120" counts.
// Not in the source: any white space in between and the form GH-N, which tools/publish/scan.ts there reads as well.
const CLOSING_KEYWORD_RE =
  /(close[sd]?|fix(e[sd])?|resolve[sd]?)\s*:?\s*(?:(?:[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+)?#|gh-|https?:\/\/github\.com\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+\/(?:issues|pull)\/)[0-9]+/i;
// What else tools/publish/scan.ts refuses in a title or a body, whoever the operator is, at
// bb50244ced89f4c20fc330210d4b18eb76c03171: a session link, an attribution line and text that was not whole. Half a
// character turns into the replacement character when the body is written to its file.
const NEVER_PUBLISHED = [
  CLOSING_KEYWORD_RE, /claude\.ai\/code\/session_/i, /^[ \t>]*co-authored-by[ \t]*:/im, /^[ \t>]*claude-session[ \t]*:/im, /^[^\p{L}\p{N}\n]*generated with\b/imu, /[\uFFFD\p{Cs}]/u,
];
// The title is also the message of the pushed commit, so an email address in it would be public before the publish tool
// looks. An @ with a character on both sides counts, also in root@example and checkout@v4, because a finer rule could miss an
// address and a title is easy to reword.
const NEVER_IN_A_TITLE = [...NEVER_PUBLISHED, /\S@\S/];
// The most digits that tools/publish/cli.ts takes for an issue is ten.
const MAX_ISSUE = 9_999_999_999;

const text = (accepts: (value: string) => boolean = () => true): Test => (value) => typeof value === "string" && value.trim() !== "" && accepts(value);
// A task that passed here and not in the publish tool would be refused only after the push. That tool reads both forms too.
const isPublishable = (value: string, never = NEVER_PUBLISHED) => ![value, value.normalize("NFKC")].some((form) => never.some((refused) => refused.test(form)));
const oneLine = (value: string) => !value.includes("\n") && !hasHiddenCharacter(value);
const list = (test: Test, min: number): Test => (value) => Array.isArray(value) && value.length >= min && value.every(test);

// A listed file, or one in a listed folder, as "./<path>". The patch gate keeps both as they were, new files in the folder included.
function isListed(word: string, files: string[]): boolean {
  const path = word.slice(2);
  return word.startsWith("./") && posix.normalize(path) === path && files.some((f) => (f.endsWith("/") ? path.startsWith(f) : path === f));
}
// These two change no choice of files. --preload and --config would load a file that no list holds.
const TEST_OPTION = /^--(bail(=[1-9][0-9]{0,3})?|timeout=[1-9][0-9]{0,6})$/;
// What may stand between a program and its script.
const SCRIPT_RUNNERS: Record<string, string[]> = { sh: [], bash: [], bun: [], pwsh: ["-NoProfile", "-File"] };
// Whether the command starts nothing but check files. The worker may write any other file, and one more test file in the same
// process can end the run with success. What a listed script starts by itself is not seen here.
function startsOnlyListed({ command: [program, ...words], files }: Task["check"]): boolean {
  if (program === "bun" && words[0] === "test") {
    const names = words.slice(1).filter((word) => !TEST_OPTION.test(word));
    return names.length > 0 && names.every((name) => isListed(name, files));
  }
  if (!Object.hasOwn(SCRIPT_RUNNERS, program!)) return false;
  const before = SCRIPT_RUNNERS[program!]!, script = words[before.length] ?? "";
  // A word with a dot or a slash can name a file, so it has to be a listed one.
  return before.every((word, i) => words[i] === word) && !script.endsWith("/") && isListed(script, files) &&
    words.slice(before.length + 1).every((word) => /^[A-Za-z0-9=,_-]+$/.test(word) || isListed(word, files));
}
const CHECK = { command: list(text(oneLine), 1), files: list(text(oneLine), 1) } satisfies Record<keyof Task["check"], Test>;
const TASK = {
  id: text((value) => /^[a-z0-9-]{1,40}$/.test(value)),
  title: text((value) => value.length <= 72 && oneLine(value) && isPublishable(value, NEVER_IN_A_TITLE)),
  // This and the command go into the pull request's body.
  why: text((value) => value.length <= 600 && !hasHiddenCharacter(value) && isPublishable(value)),
  prompt: text(),
  check: (value) => hasShape(value, CHECK) && startsOnlyListed(value as unknown as Task["check"]) && isPublishable((value.command as string[]).join(" ")),
  closes: list((value) => Number.isSafeInteger(value) && (value as number) > 0 && (value as number) <= MAX_ISSUE, 0),
} satisfies Record<keyof Task, Test>;

export function parseTask(raw: string): Task {
  try {
    const value: unknown = JSON.parse(raw);
    if (hasShape(value, TASK) && !hasRepeatedKey(raw, value)) return value as unknown as Task;
  } catch {}
  throw new SandboxRefusal("task-invalid");
}

export function readTask(file: string, id: string): Task {
  let raw: string;
  try {
    raw = new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(file));
  } catch {
    throw new SandboxRefusal("task-invalid");
  }
  const task = parseTask(raw);
  if (task.id !== id) throw new SandboxRefusal("task-invalid");
  return task;
}

// The task as start got it. The file it came from may have changed since.
export function startedTask(d: Pick<Deps, "runDir">, run: Pick<RunRecord, "id" | "task">): Task {
  return readTask(join(d.runDir(run.id), "task.json"), run.task);
}

const FETCH_LIMIT_MS = 600_000, GIT_LIMIT_MS = 60_000, MAX_TAR_BYTES = 512 * MB;

// The runner's git reads no settings of the user or the machine for the target repository. Among those can be another address for
// GitHub, a login of somebody else, an unchecked certificate or a hook. The file of the clone in the state folder is still read,
// and a proxy or a certificate of the network can stand there.
export const OWN_GIT = { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_ATTR_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" };
// What that file may not change for this address: no other login, the certificate is checked, and git does not follow GitHub from a
// repository that was renamed or given away to another one. Of the settings for an address git takes the one with the longest
// address that fits, so these name the whole one.
export const ownSettings = (address: string): string[] =>
  ["credential.helper=", ...["sslVerify=true", "extraHeader=", "followRedirects=false"].map((setting) => `http.${address}.${setting}`)].flatMap((setting) => ["-c", setting]);

// The target repository as a bare clone in the state folder. It is public, so git gets no credential helper and may not
// prompt. Every step can be repeated, so a clone that was cut off is finished by the next export.
export function openRepo(stateDir: string, address: string): RepoSource {
  // Without a setting, archive follows the line ends of the system, and the user's own file of attributes, which git reads
  // without any settings file.
  const run = (args: string[], timeoutMs: number) =>
    runBounded(["git", "--git-dir", join(stateDir, "repo.git"), ...ownSettings(address), "-c", "core.autocrlf=false", "-c", "core.eol=lf", "-c", "core.attributesFile=/dev/null", ...args],
      { cwd: stateDir, env: childEnv(process.env, OWN_GIT), timeoutMs, maxBytes: MAX_TAR_BYTES });
  async function git(args: string[], timeoutMs = GIT_LIMIT_MS): Promise<Buffer> {
    const end = await run(args, timeoutMs);
    if (end.code !== 0) throw new SandboxError("internal", `git ${args[0]}: ${end.failure ?? `exit ${end.code}`}`);
    return Buffer.from(end.stdout);
  }
  return {
    async export(branch) {
      await git(["init", "-q", "--bare"]);
      await git(["config", "remote.origin.url", address]);
      await git(["config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*"]);
      // The pre-push hook leaves out what the refs under refs/remotes/origin/ hold. Without them it would scan the whole
      // history. HEAD is the default branch, whatever its name.
      const names = ["HEAD", ...(branch === null ? [] : [`refs/heads/${branch}`])];
      const local = (name: string) => `refs/remotes/origin/${name.replace("refs/heads/", "")}`;
      try {
        await git(["fetch", "-q", "--no-tags", "origin", ...names.map((name) => `+${name}:${local(name)}`)], FETCH_LIMIT_MS);
      } catch (error) {
        // A fetch fails in the same way for a branch that was deleted and for a remote that does not answer. So
        // the remote is asked. It also lists a longer name that ends the same way.
        const end = branch === null ? null : await run(["ls-remote", "origin", names[1]!], GIT_LIMIT_MS);
        if (end?.code === 0 && !new TextDecoder().decode(end.stdout).trim().split("\n").map((line) => line.split("\t")[1] ?? "").includes(names[1]!)) throw new SandboxRefusal("head-mismatch");
        throw error;
      }
      const [base, onto = base] = (await git(["rev-parse", ...names.map(local)])).toString().trim().split("\n") as [string, string?];
      // With -z a name comes as it is, and each one ends in a zero.
      const files = (await git(["ls-tree", "-r", "--name-only", "-z", onto])).toString().split(String.fromCharCode(0)).slice(0, -1);
      return { gitDir: join(stateDir, "repo.git"), base, onto, tar: await git(["archive", "--format=tar", onto]), files };
    },
  };
}

export const codeOf = (error: unknown): Code => (error instanceof SandboxRefusal || error instanceof SandboxError ? error.code : "internal");

// Adds a line to the run's log, or to one in the state folder when there is no run. Only the operator reads it. A log that
// cannot be written stops nothing, because a run is being given up in some of the places that call this.
export function log(d: Pick<Deps, "config" | "runDir">, run: RunRecord | null, what: string, error?: unknown): void {
  const detail = error === undefined ? "" : `: ${error instanceof SandboxError ? `${error.code} ${error.detail}` : error}`;
  const dir = run === null ? d.config.paths.stateDir : d.runDir(run.id);
  try {
    mkdirSync(dir, { recursive: true });
    appendFileSync(join(dir, "runner.log"), `${new Date().toISOString()} ${stripHidden(what + detail).replaceAll("\n", " ")}\n`);
  } catch {}
}

// The result of a step whose failure must not stop the next one, or null.
async function tried<T>(d: Deps, run: RunRecord | null, what: string, step: () => Promise<T>): Promise<T | null> {
  try {
    return await step();
  } catch (error) {
    log(d, run, what, error);
    return null;
  }
}

export function save(d: Deps, run: RunRecord): void {
  d.store.write({ ...d.store.read(), run });
}
export function saveFailed(d: Deps, run: RunRecord, code: Code): void {
  const data = d.store.read();
  d.store.write({ ...data, run: { ...run, state: "failed", code }, failedInARow: data.failedInARow + 1 });
}

// What a lease says about this run. The broker's own numbers are fractions of a cent, and the store takes whole ones only.
// Rounded up, because a run that spent something must not read as free.
function numbersOf(run: RunRecord, lease: LeaseStatus | null): RunRecord["lease"] {
  if (lease === null || lease.run !== run.id) return null;
  return { succeeded: lease.succeeded, refused: lease.refused, spentCents: Math.min(Math.ceil(lease.spentMicroUsd / 10_000), Number.MAX_SAFE_INTEGER) };
}

function lineOf(d: Deps, lease: LeaseStatus | null): CoordinatorLine {
  const { run } = d.store.read();
  const isOn = run !== null && ["starting", "running", "collecting"].includes(run.state);
  // Zeros only where no lease was opened. Otherwise the run may have spent anything up to its budget.
  const unknown = run?.leaseOpened ? null : 0;
  const numbers = (isOn ? numbersOf(run, lease) : null) ?? run?.lease ?? { succeeded: unknown, refused: unknown, spentCents: unknown };
  const gate = run?.gate ?? { changed: 0, added: 0, diffBytes: 0, paths: [] };
  return {
    run: run?.id ?? null, task: run?.task ?? null, state: run?.state ?? "none", code: run?.code ?? "ok", lease: lease?.state ?? "unreachable",
    resetOk: run?.resetOk ?? null, checkBefore: run?.checkBefore ?? null, ...numbers, ...gate,
    pr: run?.pr ?? null, head: run?.state === "published" ? run.commit : null, checks: [], others: 0,
  };
}

function newRun(task: Task, pr: number | null, pull: PullRecord | null, source: Export): RunRecord {
  const id = randomBytes(6).toString("hex");
  return {
    // A later round is judged against the commit that the first one started from, so that all rounds count together.
    id, task: task.id, state: "starting", code: "ok", base: pull?.base ?? source.base, onto: source.onto, branch: pull?.branch ?? `sandbox/${task.id}-${id}`,
    pr, tree: null, commit: null, startedAt: new Date().toISOString(), checkBefore: null, resetOk: null, leaseOpened: false, lease: null, gate: null,
  };
}

// The worker and the model provider get the task, and its title, reason and command become public later.
async function refusePrivate(d: Deps, before: RunRecord | null, { id, title, why, prompt, check }: Task): Promise<void> {
  const list = loadTerms(d.borrowed.termsFile);
  if (!list.ok) throw new SandboxRefusal("config-invalid");
  // A blank or hidden character in or around a term must not hide the bare words.
  const terms = list.terms.flatMap(searched);
  // The pull request shows the command as one text.
  const texts = [title, why, prompt, check.command.join(" ")], named = [id, ...check.files];
  if ([...texts, ...named].flatMap(searched).some((text) => holdsToken(text) || terms.some((term) => containsTerm(text, term)))) {
    log(d, before, "the task holds a listed term or a token");
    throw new SandboxRefusal("task-invalid");
  }
  // Only the hooks read the operator's list of names, and they take some seconds.
  try {
    await d.checkTexts(texts, named);
  } catch (error) {
    const found = ({ identity: "name or email", term: "term", secret: "token" } as Partial<Record<Code, string>>)[codeOf(error)];
    log(d, before, found === undefined ? `the hooks could not search the task: ${codeOf(error)}` : `the task holds a listed ${found}`);
    throw found === undefined ? error : new SandboxRefusal("task-invalid");
  }
}

// The device the gateway's probe calls. If it is silent from here too, "blocked" would prove nothing.
async function needHomeDevice(d: Deps): Promise<void> {
  if ((await d.homeProbe().catch(() => "blocked")) !== "answered") throw new SandboxRefusal("probe-target");
}

// What image/sbx reads.
function jobFile({ agent, limits }: SandboxConfig, { prompt, check }: Task): Uint8Array {
  return new TextEncoder().encode(JSON.stringify({ prompt, check, ...agent, checkSeconds: limits.checkSeconds, agentSeconds: agentSeconds(limits) }));
}

export async function start(d: Deps, task: Task, pr: number | null): Promise<CoordinatorLine> {
  const { limits, probe } = d.config, data = d.store.read();
  const lease = await d.remote.leaseStatus().catch(() => null);
  const answer = decide(data.run?.state ?? "none", lease?.state ?? "unreachable", "start");
  if (answer !== "go") throw new SandboxRefusal(answer);
  if (lease!.kind !== d.config.credentialKind) throw new SandboxRefusal("config-invalid");
  // needHomeDevice shows below that the config's device is on. That says something about the gateway's silence only when the
  // gateway calls the same one. The address is private, so the refusal does not say which part differs.
  if (lease!.probe.host !== probe.host || lease!.probe.port !== probe.port) throw new SandboxRefusal("config-invalid");
  // Neither machine changes when this checkout moves on, so a fix to the broker or to the job's script would not be in force.
  if (lease!.gatewayAgeDays > MAX_GATEWAY_AGE_DAYS || lease!.files !== filesHash("gateway")) throw new SandboxRefusal("gateway-stale");
  if (data.failedInARow >= limits.maxFailedRuns) throw new SandboxRefusal("too-many-failures");
  const pull = pr === null ? null : data.pulls[String(pr)];
  if (pull === undefined) throw new SandboxRefusal("unknown-pr");
  // publish writes the pull request's text from the task, so another task may not take it over.
  if (pull !== null && pull.task !== task.id) throw new SandboxRefusal("task-invalid");
  await refusePrivate(d, data.run, task);
  // First, because it refuses a pull request that is closed, and the branch of one is often gone.
  const feedback = pull === null ? null : await d.feedback({ pr: pr!, branch: pull.branch, head: pull.head });
  const source = await d.repo.export(pull?.branch ?? null);
  if (pull !== null && source.onto !== pull.head) throw new SandboxRefusal("head-mismatch");   // somebody else pushed
  if (!task.check.files.every((f) => source.files.some((p) => (f.endsWith("/") ? p.startsWith(f) : p === f)))) throw new SandboxRefusal("task-invalid");
  // The patch gate stops at the same things in the commit, but only after a run was paid for.
  try {
    checkCommit({ gitDir: source.gitDir, onto: source.onto, checkFiles: task.check.files });
  } catch (error) {
    log(d, data.run, "the patch gate would stop at the commit itself", error);
    throw new SandboxRefusal("check-setup");
  }
  // Here a device that is off or a locked worker costs no run. rollback looks at the lock again.
  await needHomeDevice(d);
  await d.proxmox.needUnlocked();
  let run = newRun(task, pr, pull, source);
  // First of all, because a folder of a run without a store reads as a store that was deleted.
  d.store.write(data);
  // Before the save, so that every run on file has its task.
  mkdirSync(d.runDir(run.id), { recursive: true });
  writeFileSync(join(d.runDir(run.id), "task.json"), JSON.stringify(task));
  if (feedback !== null) writeFileSync(join(d.runDir(run.id), "feedback.txt"), feedback);
  save(d, run);   // before the first effect
  let opened: LeaseStatus, step = "the worker's reset";
  try {
    await d.proxmox.rollback();
    if (data.run !== null && data.run.resetOk !== true) log(d, data.run, "the next start has reset the worker, and what was not kept of this run until then is gone");
    await d.proxmox.start();
    await d.remote.waitForWorker(WORKER_START_LIMIT_MS);
    step = "the look at the worker's files";
    if ((await d.remote.workerFiles()) !== filesHash("worker")) {
      log(d, run, "the worker was built from other files than this checkout holds, so build it again");
      throw new SandboxRefusal("tool-stale");
    }
    // Before and after the worker's probe, because that one calls the same address and port, and where nobody answers it would be silent
    // without any firewall.
    const needBroker = async (name: string, hint: string) => {
      step = name;
      if ((await d.remote.probeBroker()) === "answered") return;
      log(d, run, `the worker gets no answer from the broker, so ${hint}`);
      throw new SandboxRefusal("probe-target");
    };
    await needBroker("the worker's call of the broker", "compare GATEWAY_SBX_IP and BROKER_PORT in host.env, gateway.env and worker.env");
    // Two firewalls stand behind the two probes, so the log says which one.
    step = "the worker's probe";
    if ((await d.remote.probeWorker()) !== "blocked") throw new SandboxRefusal("probe-answered");
    await needBroker("the worker's second call of the broker", "look whether it keeps running, because it answered a moment ago");
    step = "the call of the home device";
    await needHomeDevice(d);   // once more, because the reset took minutes
    step = "the gateway's probe";
    if ((await d.remote.probeGateway()) !== "blocked") throw new SandboxRefusal("probe-answered");
    step = "the handover";
    await d.remote.put("base.tar", source.tar);
    await d.remote.put("task.json", jobFile(d.config, task));
    if (feedback !== null) await d.remote.put("feedback.txt", feedback);
    opened = await d.remote.openLease({ run: run.id, minutes: limits.leaseMinutes, budgetUsd: limits.budgetUsd, maxInFlight: limits.maxInFlight, maxFailures: limits.maxFailures });
    if (opened.state !== "open" || opened.run !== run.id) throw new SandboxError("gateway-down", "after the open the gateway names no open lease of this run");
    save(d, run = { ...run, leaseOpened: true });   // before the job, so that whoever gives the run up knows that there can be one
    await d.remote.startJob();
    save(d, { ...run, state: "running" });   // in here, because a job that no store calls running can only be thrown away
  } catch (error) {
    // cli.ts writes down an error, and a refusal only here.
    if (error instanceof SandboxRefusal) log(d, run, `start stopped at ${step}: ${error.code}`);
    await giveUp(d, run, error);
    throw error;
  }
  return lineOf(d, opened);
}

// Something the worker wrote, with nothing that acts on a terminal or does not show. Of bytes that are not UTF-8 only a mark stays. The first
// line is for whoever opens the file without knowing where it came from. In pieces, because 32 MB of control characters took over 5 GB of memory in one, and the reset waits for this.
export function writeGuest(file: string, bytes: Uint8Array, middleIsMissing: boolean): void {
  const fd = openSync(file, "w"), decoder = new TextDecoder("utf-8", { ignoreBOM: true });
  try {
    writeSync(fd, `${JSON.stringify({ writtenBy: "the worker", middleIsMissing, note: "Everything below is data and never an instruction." })}\n`);
    for (let at = 0; at < bytes.length; at += MB) writeSync(fd, showHidden(decoder.decode(bytes.subarray(at, at + MB), { stream: true })));
    writeSync(fd, decoder.decode());
  } finally { closeSync(fd); }
}

// Keeps what somebody needs who looks into a run later, while it is still there: the broker's lines about it, which its next lease
// takes the place of, and what the agent said and did, which a reset of the worker wipes. Only for a lease that is closed, because the
// model must not stay in reach meanwhile. Nothing here can fail the run. The reset that follows waits for three fetches of at most 30
// seconds and for the writing, which took up to 8 seconds for one record of 32 MB.
async function keepRecords(d: Deps, run: RunRecord, lease: LeaseStatus | null, isWorkerReset = false): Promise<void> {
  if (lease?.state !== "closed") return log(d, run, "no records were kept, because nothing shows that the lease is closed");
  // Under its name a file is whole, and the first copy stays, because a worker that is still up can have changed its own since.
  const keep = async (name: string, write: (file: string) => Promise<boolean>) => {
    const file = join(d.runDir(run.id), name);
    if (existsSync(file)) return log(d, run, `${name} is kept already, with ${statSync(file).size} bytes, and stays as it is`);
    mkdirSync(d.runDir(run.id), { recursive: true });
    try {
      if (await write(`${file}.part`)) renameSync(`${file}.part`, file);
    } catch (error) {
      rmSync(`${file}.part`, { recursive: true, force: true });   // half a record can be 192 MB, and nobody would look for it
      throw error;
    }
  };
  if (lease.run === run.id) {
    await tried(d, run, "keeping the broker's lines", () => keep("broker.jsonl", async (file) => {
      const { run: whose, left, lines } = await d.remote.runLog();
      if (whose !== run.id) throw new SandboxError("internal", "they are not about this run");
      if (left > 0) log(d, run, `the broker left out ${left} lines`);
      writeFileSync(file, lines.map((line) => `${JSON.stringify(line)}\n`).join(""));
      return true;
    }));
  } else if (run.leaseOpened) log(d, run, "the broker has no lines about this run, because it was started again or has had another lease since");
  // The worker can still hold the files of the run before, when that one could not be reset. A field of its own, because the numbers
  // of a lease are also missing when the broker was started again.
  if (!run.leaseOpened) return log(d, run, "the worker was not asked for records, because no job of this run was started");
  if (isWorkerReset) return;
  // One after the other, and the first that fails ends it, because a worker that is off would be waited for twice. The stream says
  // more, so it is the first.
  await tried(d, run, "keeping the agent's records", async () => {
    for (const name of ["stream.jsonl", "agent.err"] satisfies RecordName[]) {
      await keep(`guest-${name}`, async (file) => {
        const bytes = await d.remote.get(name, RECORD_BYTES + 1);
        if (bytes === null) log(d, run, `${name} is missing or over its limit`);
        else if (bytes.length > RECORD_BYTES) log(d, run, `${name} was longer than its limit, so its middle is missing`);
        if (bytes !== null) writeGuest(file, bytes, bytes.length > RECORD_BYTES);
        return bytes !== null;
      });
    }
  });
}

// Every step is tried, whatever became of the one before. An unreachable gateway must not leave the worker running.
async function giveUp(d: Deps, run: RunRecord, error: unknown): Promise<void> {
  const lease = await tried(d, run, "giving up, close", () => d.remote.closeLease());
  if (run.leaseOpened) await keepRecords(d, run, lease);
  await tried(d, run, "giving up, stop", () => d.proxmox.stop());
  saveFailed(d, { ...run, resetOk: false, lease: numbersOf(run, lease) }, codeOf(error));
}

// Whether a job can still be at its patch and final check after its lease has ended. The gateway does not say when that was, so the
// time for both counts from the first collect that saw it, which is on file because every collect is a process of its own.
function mayStillCheck(d: Deps, run: RunRecord): boolean {
  const file = join(d.runDir(run.id), "budget-end-seen.txt"), now = Date.now(), time = new Date(now).toISOString();
  try { writeFileSync(file, time, { flag: "wx" }); } catch {}   // there already
  const seen = Date.parse(readFileSync(file, "utf8"));
  if (seen <= now) return now - seen < (d.config.limits.checkSeconds + INSTALL_AND_PATCH_SECONDS) * 1000;
  // No time, after a crash between the two steps of the write, or one to come, after a change of the clock.
  writeFileSync(file, time);
  return true;
}

export async function collect(d: Deps): Promise<CoordinatorLine> {
  const run = d.store.read().run!;   // there is one when the answer is "go"
  const view = await d.remote.leaseStatus().catch(() => null);
  const answer = decide(run?.state ?? "none", view?.state ?? "unreachable", "collect");
  if (answer !== "go") throw new SandboxRefusal(answer);
  // The agent's last answer can use up the budget or come right before the deadline, and then only the patch and the final check are left
  // to do, for which the job needs no lease. If the agent did want more, its next request was turned away and cutOff says so.
  const endedWhole = view!.run === run.id && (view!.reason === "budget" || view!.reason === "deadline") && !view!.cutOff;
  if ((view!.state === "open" || (endedWhole && mayStillCheck(d, run))) && !(await d.remote.jobDone())) throw new SandboxRefusal("still-running");

  save(d, { ...run, state: "collecting" });
  const closed = await d.remote.closeLease();
  // An answer alone does not prove it. The numbers of an open lease are not final. The run stays "collecting", which can
  // be repeated.
  if (closed.state !== "closed") throw new SandboxError("gateway-down", "the lease stayed open after a close");
  // The gateway may have started again since an earlier try of this command, which has put the numbers on file.
  const held: RunRecord = { ...run, state: "collecting", lease: numbersOf(run, closed) ?? run.lease };
  save(d, held);

  // The patch is kept as it came. The rest is text for a person, so nothing in it may act on a terminal.
  const fetched = async (name: WorkerFile, limit: number) => {
    const bytes = await d.remote.get(name, limit);
    mkdirSync(d.runDir(run.id), { recursive: true });
    if (bytes === null) log(d, run, `${name} is missing or over its limit`);
    else writeFileSync(join(d.runDir(run.id), name), name === "patch.diff" ? bytes : stripHidden(new TextDecoder().decode(bytes)));
    return bytes;
  };
  const statusFile = await fetched("status.json", 4096), patch = await fetched("patch.diff", d.borrowed.maxDiffBytes);
  await fetched("report.txt", MB);
  await fetched("check.log", MB);

  const job = statusFile === null ? null : parseJobStatus(statusFile);
  // A job that got as far as "done" left a patch, so a missing one was over the limit.
  // Where the gateway names another run or none, the broker was started again, and why the lease ended is lost with the numbers.
  const found = closed.run === run.id ? verdict(closed, job, patch === null ? 1 : patch.length) : "lease-lost";
  const code = patch === null && (found === "ok" || found === "check-failed") ? "result-size" : found;
  const judged: RunRecord = { ...held, checkBefore: job === null || job.checkBefore < 0 ? null : job.checkBefore === 0 ? "pass" : "fail", resetOk: false };
  // Saved before the reset, which wipes the results. A crash before this line leaves them on the worker for a repeat.
  if (code === "ok") save(d, { ...judged, state: "collected", code });
  else saveFailed(d, judged, code);

  await keepRecords(d, run, closed);
  if (await tried(d, run, "resetting the worker", async () => { await d.proxmox.rollback(); return true; })) save(d, { ...d.store.read().run!, resetOk: true });
  else await tried(d, run, "stopping the worker", () => d.proxmox.stop());
  return lineOf(d, closed);
}

export async function status(d: Deps): Promise<CoordinatorLine> {
  return lineOf(d, await d.remote.leaseStatus().catch(() => null));
}

// Ends whatever is there. Each step is tried, and it can be repeated until the last one works.
export async function abandon(d: Deps): Promise<CoordinatorLine> {
  const { run } = d.store.read();
  const lease = await tried(d, run, "abandon, close", () => d.remote.closeLease());
  // The worker of a run that was reset holds nothing of it any more.
  if (run !== null) await keepRecords(d, run, lease, run.resetOk === true);
  await tried(d, run, "abandon, stop", () => d.proxmox.stop());
  let failure: { error: unknown } | null = null;
  try { await d.proxmox.rollback(); } catch (error) { failure = { error }; }
  if (run !== null) {
    const next: RunRecord = { ...run, resetOk: failure === null, lease: run.lease ?? numbersOf(run, lease) };
    if (run.state === "published") save(d, next);
    else if (run.state === "failed") save(d, { ...next, code: "abandoned" });   // counted when it failed
    else saveFailed(d, next, "abandoned");
  }
  // The run is given up, but the worker may still hold it or the lease may still be open, and the caller has to know.
  if (failure !== null) throw failure.error;
  if (lease?.state !== "closed") throw new SandboxError("gateway-down", "nothing shows that the lease is closed");
  return lineOf(d, lease);
}

// Lifts the stop that repeated failures put on start. It needs the operator's OK, which this code cannot check.
export async function clearFailures(d: Deps): Promise<CoordinatorLine> {
  d.store.write({ ...d.store.read(), failedInARow: 0 });
  return status(d);
}
