// The one line a command prints for the coordinator. Numbers, fixed words and paths the default branch already has.
// Every field is checked here whatever its type says, because this is the last place before a model reads it.
import { CODES, type Code } from "./codes";
import { LEASE_VIEWS, RUN_STATES, type LeaseView, type RunState } from "./states";

const RESULTS = ["success", "failure", "pending", "other"] as const;
export interface CheckResult { name: string; result: (typeof RESULTS)[number] }

export interface CoordinatorLine {
  run: string | null;
  task: string | null;
  state: RunState;
  code: Code;
  lease: LeaseView;
  resetOk: boolean | null;               // false: the worker was not put back after the run
  checkBefore: "pass" | "fail" | null;   // the check on the commit the run started from: the base, or in a later round the pull request's last commit
  succeeded: number | null;   // these three are null when nobody knows them
  refused: number | null;
  spentCents: number | null;
  changed: number;      // files that exist at base, the default branch commit
  added: number;        // every other file, counted and never named. One from an earlier round counts here too
  diffBytes: number;
  paths: string[];      // only of the changed files, so never a name the worker chose
  pr: number | null;
  head: string | null;
  checks: CheckResult[]; // only names in requiredChecks
  others: number;        // all other checks, counted
}

const PATH_RE = /^[A-Za-z0-9._\/-]{1,200}$/;   // as long as the gate takes one
const known = (n: number | null) => (Number.isSafeInteger(n) && n! >= 0 ? n : null);
const whole = (n: number) => known(n) ?? 0;

export function formatLine(l: CoordinatorLine, requiredChecks: readonly string[]): string {
  return JSON.stringify({
    run: l.run !== null && /^[0-9a-f]{12}$/.test(l.run) ? l.run : null,
    task: l.task !== null && /^[a-z0-9-]{1,40}$/.test(l.task) ? l.task : null,
    state: RUN_STATES.includes(l.state) ? l.state : "failed",
    code: (CODES as readonly string[]).includes(l.code) ? l.code : "internal",
    lease: LEASE_VIEWS.includes(l.lease) ? l.lease : "unreachable",
    resetOk: typeof l.resetOk === "boolean" ? l.resetOk : null,
    checkBefore: l.checkBefore === "pass" || l.checkBefore === "fail" ? l.checkBefore : null,
    succeeded: known(l.succeeded), refused: known(l.refused), spentCents: known(l.spentCents),
    changed: whole(l.changed), added: whole(l.added), diffBytes: whole(l.diffBytes),
    paths: l.paths.filter((p) => PATH_RE.test(p)).slice(0, 100),
    pr: l.pr !== null && Number.isSafeInteger(l.pr) ? l.pr : null,
    head: l.head !== null && /^[0-9a-f]{40}$/.test(l.head) ? l.head : null,
    checks: l.checks.filter((c) => requiredChecks.includes(c.name) && RESULTS.includes(c.result)).map(({ name, result }) => ({ name, result })),
    others: whole(l.others),
  });
}
