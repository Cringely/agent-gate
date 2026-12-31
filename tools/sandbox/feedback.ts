// What GitHub says about a pull request that the runner opened: the text a later round starts with, and the state of its
// checks. A log, a review and a comment can hold orders to whoever reads them. They go into that one text for the worker
// and nowhere else, so every error here is a fixed sentence. A listing is read to its end or not at all.
import { SandboxError, SandboxRefusal } from "./errors";
import { stripHidden } from "./gate/gate";
import { isRecord, isWhole, parseStrict } from "./json";
import type { CheckResult } from "./line";
import { DEFAULT_BRANCH } from "./publish";

// One call of gh with these arguments, which cli.ts limits in time. null when it failed or gave more than maxBytes.
export type GhRead = (args: string[], maxBytes: number) => Promise<Uint8Array | null>;

// All of the feedback goes into the agent's first prompt, together with the task, and has to fit into what the model can read.
const MAX_ANSWER_BYTES = 16 * 1_048_576, MAX_FEEDBACK_BYTES = 300_000, MAX_LOG_BYTES = 200_000;
const PER_PAGE = 100, MAX_PAGES = 10, MAX_LOGS = 20;
const FAILED: readonly unknown[] = ["failure", "timed_out"];
// The words that GitHub has for the end of a run. Any other one could be a text that somebody chose.
const ENDS: readonly unknown[] = ["success", "failure", "neutral", "cancelled", "skipped", "timed_out", "action_required", "startup_failure", "stale"];
const CUT = "[The beginning is missing here, because the text is too long.]\n";
const GUIDE = 'Lines that begin with "| " are quoted: from a log, from the reviewer, or the name of a job or a file. Only the other lines are from the program that started this round.\n\n';

type Entry = Record<string, unknown>;
const unreadable = (what: string) => new SandboxError("internal", `${what} could not be read whole`);
const question = (path: string, fields: string[] = []) => ["api", "--method", "GET", path, ...fields.flatMap((field) => ["-f", field])];

async function ask(gh: GhRead, what: string, path: string, fields?: string[]): Promise<unknown> {
  const bytes = await gh(question(path, fields), MAX_ANSWER_BYTES);
  if (bytes !== null) try { return parseStrict(bytes); } catch {}
  throw unreadable(what);
}

// Every entry of a listing. key names the entries in an answer that also counts them. An answer without a count is the
// list itself, and only an empty page ends it, because GitHub does not say that a short page is the last one.
async function list(gh: GhRead, what: string, path: string, key: string | null, fields: string[] = []): Promise<Entry[]> {
  const read = async (page: number): Promise<unknown[]> => {
    const answer = await ask(gh, what, path, [...fields, `per_page=${PER_PAGE}`, `page=${page}`]);
    return key === null ? [answer] : isRecord(answer) ? [answer[key], answer.total_count] : [];
  };
  const found = new Map<unknown, Entry>();
  let count: unknown, first: unknown[] = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const [entries, total] = await read(page);
    if (page === 1) count = total;
    // Another count on a later page means the same as an id for the second time, see below.
    if (!Array.isArray(entries) || total !== count) break;
    // An id for the second time means that the listing moved between two pages, and another entry may have been missed.
    if (!entries.every((entry) => isRecord(entry) && isWhole(entry.id) && !found.has(entry.id) && found.set(entry.id, entry))) break;
    if (page === 1) first = [...found.keys()];
    if (key === null ? entries.length > 0 : found.size !== total) continue;
    // One entry can come in while another one goes out, and then neither the count nor an id tells. It shows on the first page,
    // unless both happened further back.
    if (found.size > first.length) {
      const [again, countNow] = await read(1);
      if (countNow !== count || !Array.isArray(again) || again.length !== first.length || !again.every((entry, n) => isRecord(entry) && entry.id === first[n])) break;
    }
    return [...found.values()];
  }
  throw unreadable(what);
}

// The last limit bytes of a text at most, never from inside a character.
function lastOf(bytes: Uint8Array, limit: number): string {
  let from = Math.max(0, bytes.length - limit);
  if (from > 0) for (; (bytes[from]! & 0xc0) === 0x80; from++);
  return new TextDecoder().decode(bytes.subarray(from));
}
// A log holds what the worker's own code printed, and that could look like a review or like a heading here. The worker also chose the
// names of its files. So each line that somebody else wrote gets a mark, and a title holds only words of this file.
// Every sign that can end a line does so here. stripHidden alone would take out all but the line feed and join what stood around them.
const LINE_END = /\r\n|[\n\v\f\r\x85\p{Zl}\p{Zp}]/u;
const quoted = (text: string) => text.split(LINE_END).map(stripHidden).join("\n").trim().split("\n").map((line) => `| ${line}`).join("\n");
const part = (title: string, text: string) => `${title}:\n${text}\n`;

const isRepo = (value: unknown, repo: string) => isRecord(value) && String(value.full_name).toLowerCase() === repo.toLowerCase();

// Refuses unless the pull request still is what the runner left: open, on the default branch, with this commit as its last.
// Gives back the name of its branch.
export async function requireSamePull(repo: string, pr: number, head: string, gh: GhRead): Promise<string> {
  const pull = await ask(gh, "the pull request", `repos/${repo}/pulls/${pr}`);
  if (!isRecord(pull) || typeof pull.state !== "string" || !isRecord(pull.base) || !isRecord(pull.head) || typeof pull.head.sha !== "string" || typeof pull.head.ref !== "string") throw unreadable("the pull request");
  // Closed or merged. Its round is over for good, and a new pull request in its place is not this one.
  if (pull.state !== "open") throw new SandboxRefusal("unknown-pr");
  // Its base can be changed, and GitHub answers for a repository that was renamed or given away with the one it is now.
  if (pull.base.ref !== DEFAULT_BRANCH || !isRepo(pull.base.repo, repo) || !isRepo(pull.head.repo, repo)) throw new SandboxRefusal("unknown-pr");
  if (pull.head.sha !== head) throw new SandboxRefusal("head-mismatch");
  return pull.head.ref;
}

// Whether a workflow run belongs to this pull request. Anybody can fork the repository and open another one at the same commit,
// and GitHub names its runs too. A repository that is null is a fork that was deleted. A run of CodeQL's default setup has the
// number of its pull request in place of the branch.
function isRunOf(run: Entry, repo: string, pr: number, branch: string): boolean {
  const from = run.head_repository;
  if (from === null) return false;
  if (!isRecord(from) || typeof from.full_name !== "string") throw unreadable("the workflow runs");
  if (!isRepo(from, repo)) return false;
  if (typeof run.head_branch !== "string") throw unreadable("the workflow runs");
  return run.head_branch === branch || run.head_branch === `refs/pull/${pr}/head`;
}

// The logs come first and the newest review last, because a text that is too long loses its beginning.
export async function readFeedback(repo: string, pr: number, head: string, botUserId: number, gh: GhRead): Promise<Uint8Array> {
  const branch = await requireSamePull(repo, pr, head, gh);

  const all = await list(gh, "the workflow runs", `repos/${repo}/actions/runs`, "workflow_runs", [`head_sha=${head}`]);
  if (all.some((run) => run.head_sha !== head)) throw unreadable("the workflow runs");
  const runs = all.filter((run) => isRunOf(run, repo, pr, branch));
  const failed: Entry[] = [], canceled: Entry[] = [], parts: string[] = [];
  // A run that has not ended can hold a job that failed already.
  for (const run of runs.filter((run) => run.conclusion !== "success")) {
    if (failed.length > MAX_LOGS) break;
    const jobs = await list(gh, "the jobs", `repos/${repo}/actions/runs/${run.id}/jobs`, "jobs");
    failed.push(...jobs.filter((job) => FAILED.includes(job.conclusion)));
    // A job over its time limit may read as canceled. No real answer has shown which word GitHub uses.
    canceled.push(...jobs.filter((job) => job.conclusion === "cancelled"));
  }
  if (failed.length + canceled.length > MAX_LOGS) parts.push(`More jobs failed or were canceled than the ${MAX_LOGS} whose logs are here.\n`);
  // A canceled job gets only a place that no failed one needs, and stands first, where a text that is too long is cut.
  for (const job of [...canceled.slice(0, Math.max(0, MAX_LOGS - failed.length)), ...failed.slice(0, MAX_LOGS)]) {
    // One log that is too long or gone must not end every later round, so this read alone may fail.
    const log = await gh(question(`repos/${repo}/actions/jobs/${job.id}/logs`), MAX_ANSWER_BYTES);
    parts.push(part(`The log of a ${job.conclusion === "cancelled" ? "canceled" : "failed"} job, its name first`, `${quoted(`${job.name}`)}\n` + (log === null ? "It could not be read, or it is too long." : (log.length > MAX_LOG_BYTES ? CUT : "") + quoted(lastOf(log, MAX_LOG_BYTES)))));
  }
  // How the runs stand, because a commit without a failed job may have runs that are not over or never got to one.
  const states = runs.map((run) => (run.status === "completed" ? ENDS.includes(run.conclusion) ? `ended as ${run.conclusion}` : "ended in another way" : "not ended yet"));
  parts.push(part("The workflow runs on this commit", [...new Set(states)].map((state) => `${states.filter((other) => other === state).length} ${state}`).join("\n") || "There are none."));

  // By number. A login can be changed, and another account can then take it.
  // user is null for an account that is gone, and a body or a commit can be null too. Anything else that is no such value could be
  // the reviewer's, and leaving it out would read as "wrote nothing".
  const orText = (value: unknown) => value === null || typeof value === "string";
  const written = async (what: string, path: string, commit: string) => {
    const entries = await list(gh, what, `repos/${repo}/pulls/${pr}/${path}`, null);
    if (!entries.every(({ user, body, [commit]: on }) => (user === null || (isRecord(user) && isWhole(user.id))) && orText(body) && orText(on))) throw unreadable(what);
    return entries.flatMap((entry) => (isRecord(entry.user) && entry.user.id === botUserId && typeof entry.body === "string" && entry.body.trim() !== "" ? [{ ...entry, body: entry.body }] : []));
  };
  const by = (commit: unknown) => `The reviewer on ${commit === head ? "this" : "an earlier"} commit`;
  const before = parts.length;
  for (const comment of (await written("the comments", "comments", "original_commit_id")) as (Entry & { body: string })[]) {
    parts.push(part(`${by(comment.original_commit_id)}, the place first`, quoted(`${comment.path}${isWhole(comment.line) ? ` line ${comment.line}` : ""}\n${comment.body}`)));
  }
  for (const review of (await written("the reviews", "reviews", "commit_id")) as (Entry & { body: string })[]) parts.push(part(by(review.commit_id), quoted(review.body)));

  if (parts.length === before) parts.push("The reviewer wrote nothing.\n");
  const whole = new TextEncoder().encode(parts.join("\n")), room = MAX_FEEDBACK_BYTES - GUIDE.length;
  // What a cut leaves of a line has lost its mark.
  return new TextEncoder().encode(GUIDE + (whole.length <= room ? new TextDecoder().decode(whole) : `${CUT}| ${lastOf(whole, room - CUT.length - 2)}`));
}

export async function checkResults(repo: string, head: string, required: string[], gh: GhRead): Promise<{ checks: CheckResult[]; others: number }> {
  const runs = await list(gh, "the checks", `repos/${repo}/commits/${head}/check-runs`, "check_runs", ["filter=latest"]);
  if (runs.some((run) => run.head_sha !== head)) throw unreadable("the checks");
  const resultOf = (run: Entry): CheckResult["result"] => run.status !== "completed" ? "pending" : run.conclusion === "success" ? "success" : FAILED.includes(run.conclusion) ? "failure" : "other";
  const checks = [...new Set(required)].map((name) => {
    const results = runs.filter((run) => run.name === name).map(resultOf);
    // Any workflow can report under a required name, so a success never hides another result. No report yet is pending.
    return { name, result: (["failure", "pending", "other", "success"] as const).find((result) => results.includes(result)) ?? "pending" };
  });
  return { checks, others: runs.filter((run) => !(required as unknown[]).includes(run.name)).length };
}
