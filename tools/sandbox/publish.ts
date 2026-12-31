// Turns a collected run into a pull request: the patch gate, the checks, the push and the publish tool, in that order.
// Each step that matters is on file before the next one, so a publish that was cut off can be repeated and pushes no second
// commit and opens no second pull request. The token is asked for only after the gate and the checks have
// passed the change, once for the push and once for each question to gh.
import { readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { runChecks } from "./checks";
import type { Code } from "./codes";
import { SandboxRefusal } from "./errors";
import type { runGateChild } from "./gate/cli";
import type { GateResult } from "./gate/gate";
import type { CoordinatorLine } from "./line";
import { codeOf, log, save, saveFailed, startedTask, status, type Deps, type Task } from "./runner";
import { decide } from "./states";
import type { RunRecord } from "./store";

export interface PublishTools {
  gate: typeof runGateChild;
  checks: typeof runChecks;
  toolState: () => { revision: string; dirty: boolean };                                             // the pinned clone
  goesToGitHub: () => Promise<boolean>;                                                              // git with the machine's own settings, and through the clone's hook
  token: () => string;
  remoteHead: (branch: string) => Promise<string | null>;
  push: (commit: string, branch: string, isNew: boolean, token: string) => Promise<boolean>;
  // null only when the branch never had one. One that is closed or goes elsewhere refuses.
  findPull: (branch: string) => Promise<{ number: number; head: string } | null>;
  publishTool: (args: string[]) => Promise<{ code: number | null; stdout: string }>;
}

export const DEFAULT_BRANCH = "master";
export const hooksOf = (toolClone: string): string => join(toolClone, "core", "claude", "hooks");
// The text a pull request gets, in the run's folder. It is written once the checks have passed it, and a repeat sends it as it is.
const BODY_FILE = "body.md";
// What the checks say about the change itself. The same patch would be refused again, so the run is over. The gate's
// codes are of this kind too, all but one.
const ABOUT_THE_CHANGE: readonly Code[] = ["secret", "identity", "term", "attribution", "closing-keyword", "path-mismatch"];
const BEFORE = { fail: "failed", pass: "also passed", unknown: "was not measured" };

// Written from the task and from numbers. Nothing the worker chose goes in, not even a file's name.
// In a later round the worker starts from the pull request's last commit, so what the check said before says nothing about the base.
export function buildBody(task: Task, gate: Extract<GateResult, { ok: true }>, checkBefore: "pass" | "fail" | null, isLaterRound = false): string {
  const added = gate.files.filter((file) => file.isNew).length;
  return [
    task.why, "",
    "**Changed**", `- ${gate.files.length - added} files changed, ${added} new`, "",
    "**Tested**", `- \`${task.check.command.join(" ")}\` passed after the change, as the sandbox reports. ${isLaterRound ? "Before this round, on the pull request's last commit," : "Before the change"} it ${BEFORE[checkBefore ?? "unknown"]}. CI runs the suites again.`, "",
    "**Known gaps**", "- Written by an unattended agent. No person has read the change.", "",
    ...(task.closes.length === 0 ? [] : [...task.closes.map((issue) => `Closes #${issue}`), ""]),
    // The two forms that agent-harness-core's CONTRIBUTING.md allows here.
    gate.files.some((file) => file.path === "README.md") ? "Docs: README updated: see its part of the diff"
      : "Docs: README still accurate: assumed, because this change does not touch README. Nobody has checked it",
    "",
  ].join("\n");
}

export async function publish(d: Deps, tools: PublishTools): Promise<CoordinatorLine> {
  const { config } = d, found = d.store.read().run;
  // The lease does not matter here, and the table gives one answer for all three views of it.
  const answer = decide(found?.state ?? "none", "unreachable", "publish");
  if (answer !== "go") throw new SandboxRefusal(answer);
  if (!(await tools.goesToGitHub())) throw new SandboxRefusal("check-setup");
  const tool = tools.toolState();
  if (tool.dirty || tool.revision !== (await tools.remoteHead(DEFAULT_BRANCH))) throw new SandboxRefusal("tool-stale");
  const requireSameTool = (when: string) => {
    let why: string | null = "unreadable";
    try {
      const now = tools.toolState();
      why = now.dirty ? "not clean" : now.revision !== tool.revision ? "another commit" : null;
    } catch {}
    if (why === null) return;
    // Fixed words only. The text of an error could hold a path.
    log(d, run, `tool-moved ${when}: ${why}`);
    throw new SandboxRefusal("tool-moved");
  };

  const task = startedTask(d, found!), bodyFile = join(d.runDir(found!.id), BODY_FILE);
  let run: RunRecord = found!;
  const { branch } = run;
  // The run's pull request, on file as soon as it is seen. Once it is closed or merged it gets nothing more, and no new one
  // is opened in its place.
  const openPull = async () => {
    const pull = await tools.findPull(branch);
    if (run.pr !== null && pull?.number !== run.pr) throw new SandboxRefusal("unknown-pr");
    if (run.pr === null && pull !== null) save(d, run = { ...run, pr: pull.number });
    return pull;
  };
  const at = await tools.remoteHead(branch);
  // Somebody else's commit lies on top or in place of one that may have been pushed. Before anything on file changes, because the
  // repeat after it is gone needs the commit that is there then.
  if (run.commit !== null && at !== null && at !== run.commit && at !== run.onto) throw new SandboxRefusal("head-mismatch");
  // Until the commit is on GitHub nothing is public, so the hooks and the lists of today judge the change again.
  if (run.commit === null || at !== run.commit) run = await prepare(d, tools, run, task, bodyFile);
  const commit = run.commit!;

  if (at !== commit) {
    // An earlier publish may have opened the pull request without hearing of it, and somebody may have closed it since. Asked only
    // here, because gh needs the token.
    await openPull();
    // Deleted, put back or moved on by somebody else. The push itself holds to the same, for a change after this look.
    if (run.pr !== null && at !== run.onto) throw new SandboxRefusal("head-mismatch");
    // The checks can take minutes. The hooks that this push starts come from the clone and get the token with it.
    requireSameTool("before the push");
    if (!(await tools.goesToGitHub())) throw new SandboxRefusal("check-setup");
    const token = tools.token();
    // The text of an error stays here, because it could hold what the call was given.
    if (!(await tools.push(commit, branch, run.pr === null, token).catch(() => false))) throw new SandboxRefusal("push-failed");
    if ((await tools.remoteHead(branch)) !== commit) throw new SandboxRefusal("head-mismatch");
  }

  const pull = await openPull();
  // The push can take minutes as well, and the publish tool comes from the clone and asks gh for a token.
  requireSameTool("before the publish tool");
  const { code } = await tools.publishTool([
    "pr", ...(pull === null ? ["create"] : ["edit", "--pr", String(pull.number)]), "--repo", config.repo, "--base", DEFAULT_BRANCH,
    // The title in one word with its option, because the publish tool would take one that starts with a hyphen for another option.
    ...(pull === null ? ["--head", branch] : []), `--title=${task.title}`, "--body-file", bodyFile, ...(task.closes.length === 0 ? [] : ["--closes", task.closes.join(",")]),
  ]);
  if (code !== 0) {
    log(d, run, `the publish tool ended with ${code === null ? "no exit code" : `exit ${code}`}`);
    throw new SandboxRefusal("publish-failed");
  }
  const made = await openPull();
  if (made === null) throw new SandboxRefusal("publish-failed");
  if (made.head !== commit) throw new SandboxRefusal("head-mismatch");
  requireSameTool("at the end");

  const data = d.store.read();
  d.store.write({
    ...data, run: { ...run, state: "published", code: "ok", pr: made.number }, failedInARow: 0,
    pulls: { ...data.pulls, [made.number]: { task: run.task, branch, base: run.base, head: commit } },
  });
  return status(d);
}

// The gate and the checks. Hands back the run with a commit that may be pushed.
async function prepare(d: Deps, tools: PublishTools, found: RunRecord, task: Task, bodyFile: string): Promise<RunRecord> {
  const { borrowed } = d, gitDir = join(d.config.paths.stateDir, "repo.git");
  const patch = new Uint8Array(readFileSync(join(d.runDir(found.id), "patch.diff")));
  let run: RunRecord = { ...found, state: "publishing", tree: null, commit: null };
  save(d, run);
  const refuse = (code: Code): never => { saveFailed(d, run, code); throw new SandboxRefusal(code); };

  const gate = await tools.gate({ gitDir, onto: run.onto, base: run.base, maxDiffBytes: borrowed.maxDiffBytes, checkFiles: task.check.files }, patch);
  // The gate's process also answers this when it broke or ran out of time, so a repeat may go well.
  if (!gate.ok && gate.code === "patch-unreadable") throw new SandboxRefusal(gate.code);
  if (!gate.ok) return refuse(gate.code);
  const old = gate.files.filter((file) => !file.isNew).map((file) => file.path);
  // The worker chose the name of a new file, so it is only counted.
  run = { ...run, gate: { changed: old.length, added: gate.files.length - old.length, diffBytes: gate.diffBytes, paths: old } };
  save(d, run);

  const body = buildBody(task, gate, run.checkBefore, run.onto !== run.base);
  let commit: string;
  try {
    ({ commit } = await tools.checks({
      hooks: hooksOf(borrowed.toolClone), gitDir, tree: gate.tree, base: run.base, parent: run.onto, paths: gate.files.map((file) => file.path),
      branch: run.branch, title: task.title, body, owner: borrowed.owner, termsFile: borrowed.termsFile, identityHome: homedir(),
    }));
  } catch (error) {
    const code = codeOf(error);
    if (ABOUT_THE_CHANGE.includes(code)) return refuse(code);
    // cli.ts writes down an error, and a refusal only here.
    if (error instanceof SandboxRefusal) log(d, run, `the checks before the push could not be made: ${code}`);
    throw error;
  }
  // The body first, so that every commit on file has the text that was checked with it.
  writeFileSync(bodyFile, body);
  run = { ...run, tree: gate.tree, commit };
  save(d, run);
  return run;
}
