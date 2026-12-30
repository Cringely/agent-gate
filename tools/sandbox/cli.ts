// The runner's command line:
//   bun --cwd <empty folder> <absolute path>/tools/sandbox/cli.ts <start --task <id> [--pr <n>] | collect | status | publish | abandon | clear-failures> --config <absolute path>
// It prints one JSON line (line.ts) and nothing else. Exit codes: 0 done, 2 refused, which includes a collected run that
// failed, 1 anything else. The detail of an error goes to runner.log in the run's folder.
import { accessSync, constants, existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { tcpProbe } from "./broker/probe";
import { runChecks } from "./checks";
import { loadConfig, readBorrowed, type Borrowed, type SandboxConfig } from "./config";
import { SandboxError, SandboxRefusal } from "./errors";
import { runGateChild } from "./gate/cli";
import { childEnv, cwdHasAutoloadFile, requireCurrentCheckout, requireQuietFetch, toolState } from "./guard";
import { hasShape, isWhole, parseStrict } from "./json";
import { formatLine, type CoordinatorLine } from "./line";
import { runBounded } from "./proc";
import { Proxmox } from "./proxmox";
import { DEFAULT_BRANCH, hooksOf, publish, type PublishTools } from "./publish";
import { openRemote } from "./remote";
import { abandon, clearFailures, codeOf, collect, log, openRepo, readTask, start, status, type Deps } from "./runner";
import { Store } from "./store";

const TOOL_REPO = "Cringely/agent-gate";
// Long enough for a key command that has to ask a password manager over the network.
const SECRET_LIMIT_MS = 60_000, MAX_SECRET_BYTES = 4096;

const PLAIN = { collect, status, abandon, "clear-failures": clearFailures, publish: (d: Deps) => publish(d, openPublishTools(d.config, d.borrowed, (what) => log(d, d.store.read().run, what))) };
export type Command = { config: string } & ({ name: "start"; task: string; pr: number | null } | { name: keyof typeof PLAIN });

export function parseCommand(args: string[]): Command {
  try {
    const option = { type: "string", multiple: true } as const;
    const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { config: option, task: option, pr: option } });
    // An option given twice has no meaning that is safe to guess.
    const once = Object.values(values).every((given) => given.length === 1);
    const [name, ...rest] = positionals, config = values.config?.[0], task = values.task?.[0], pr = values.pr?.[0];
    if (once && rest.length === 0 && name !== undefined && config !== undefined) {
      if (name === "start") {
        if (task !== undefined && /^[a-z0-9-]{1,40}$/.test(task) && (pr === undefined || (/^[1-9][0-9]*$/.test(pr) && Number.isSafeInteger(Number(pr))))) return { name, config, task, pr: pr === undefined ? null : Number(pr) };
      } else if (Object.hasOwn(PLAIN, name) && task === undefined && pr === undefined) return { name: name as keyof typeof PLAIN, config };
    }
  } catch {}
  throw new SandboxRefusal("usage");
}

// Reads the certificate and the token at the first call that needs them, so that a command that only looks holds no
// credential, and abandon still closes the lease when the token cannot be had.
function openProxmox({ proxmox, paths }: SandboxConfig): Deps["proxmox"] {
  const { url, node, vmid, tokenId, caFile, secretCommand } = proxmox;
  async function connect(): Promise<Proxmox> {
    let ca: string;
    try { ca = readFileSync(caFile, "utf8"); } catch { throw new SandboxError("proxmox", "caFile cannot be read"); }
    const end = await runBounded(secretCommand, { cwd: paths.stateDir, env: childEnv(process.env), timeoutMs: SECRET_LIMIT_MS, maxBytes: MAX_SECRET_BYTES });
    const token = new TextDecoder().decode(end.stdout).trim();
    if (end.code !== 0 || token === "") throw new SandboxError("proxmox", `secretCommand gave no token: ${end.failure ?? `exit ${end.code}`}`);
    return new Proxmox({ url, node, vmid, tokenId, token, ca });
  }
  let connected: Promise<Proxmox> | undefined;
  const client = () => (connected ??= connect());
  return { needUnlocked: async () => (await client()).needUnlocked(), rollback: async () => (await client()).rollback(), start: async () => (await client()).start(), stop: async () => (await client()).stop() };
}

export function openDeps(config: SandboxConfig, borrowed: Borrowed, store: Store): Deps {
  const { stateDir } = config.paths;
  return {
    config, borrowed, store, proxmox: openProxmox(config), remote: openRemote(config), repo: openRepo(stateDir, `https://github.com/${config.repo}.git`),
    // Never with a longer limit. A device that is off would then read as refused and not as blocked, see broker/probe.ts.
    homeProbe: () => tcpProbe(config.probe.host, config.probe.port),
    // So a start with --pr fails here and counts as a failed run.
    feedback: async () => { throw new SandboxError("internal", "nothing reads the feedback of a pull request yet"); },
    runDir: (run) => join(stateDir, "runs", run),
  };
}

const GIT_LIMIT_MS = 60_000, GH_LIMIT_MS = 60_000, PUBLISH_LIMIT_MS = 600_000, MAX_ANSWER_BYTES = 1_048_576;
// pre-push reads the whole change again, and checks.ts gives it ten minutes for that.
const PUSH_LIMIT_MS = 900_000;

// The programs behind publish. The address of the repository is in the clone as its remote "origin". The token is in no
// argument, because other processes can read those. It goes to git and gh as a variable of that one child.
// note gets a line for the run's log.
export function openPublishTools({ repo, paths: { stateDir, publishHome } }: SandboxConfig, { owner, toolClone }: Borrowed, note: (what: string) => void): PublishTools {
  const run = (cmd: string[], timeoutMs: number, extra: Record<string, string> = {}, cwd = stateDir) =>
    runBounded(cmd, { cwd, env: childEnv(process.env, extra), timeoutMs, maxBytes: MAX_ANSWER_BYTES });
  // The user's own settings of git stay in force, because a proxy or a certificate of the network stands there. These may not: another
  // helper, an unchecked certificate, a header that logs in as somebody else, and following GitHub from the address of a repository
  // that was renamed or given away to another one. Of the settings for an address git takes the one with the longest address that
  // fits, so they name the whole one.
  const address = `https://github.com/${repo}.git`;
  const git = (settings: string[]) =>
    ["git", "--git-dir", join(stateDir, "repo.git"), ...["credential.helper=", ...["sslVerify=true", "extraHeader=", "followRedirects=false"].map((setting) => `http.${address}.${setting}`), ...settings].flatMap((setting) => ["-c", setting])];
  const failed = (what: string, end: { code: number | null; failure?: string | null }) => new SandboxError("publish-failed", `${what}: ${end.failure ?? `exit ${end.code}`}`);
  // Of the named account, never of the one that is active in gh.
  const token = (): string => {
    let end;
    try {
      end = Bun.spawnSync(["gh", "auth", "token", "-u", owner.ghUser], { cwd: stateDir, env: childEnv(process.env), stdin: "ignore", stdout: "pipe", stderr: "ignore", timeout: GH_LIMIT_MS });
    } catch {
      throw new SandboxError("publish-failed", "gh cannot be started");
    }
    const value = end.stdout.toString().trim();
    if (end.exitCode !== 0 || !/^[!-~]+$/.test(value)) throw failed("gh gave no token", { code: end.exitCode });
    return value;
  };
  return {
    gate: runGateChild, checks: runChecks, token,
    toolState: () => toolState(toolClone, childEnv(process.env)),
    async goesToGitHub() {
      // git's curl takes a login from here before it asks the helper, so the push would come from another account.
      if ([homedir(), process.env.HOME ?? ""].some((home) => home !== "" && [".netrc", "_netrc"].some((name) => existsSync(join(home, name))))) {
        note("a .netrc or _netrc in the home folder would log the push in");
        return false;
      }
      // As the settings of the clone and of the user make them. A push can have addresses of its own, and more than one.
      for (const push of [[], ["--push"]]) {
        const end = await run([...git([]), "remote", "get-url", ...push, "--all", "origin"], GIT_LIMIT_MS);
        if (end.code === 0 && new TextDecoder().decode(end.stdout) === `${address}\n`) continue;
        note(end.code === 0 ? "the clone or the user's git sends origin to another address" : "git does not say where origin leads");
        return false;
      }
      // git leaves out a hook that is not there, and on Linux one that may not be executed, and pushes all the same.
      try { accessSync(join(hooksOf(toolClone), "pre-push"), process.platform === "win32" ? constants.F_OK : constants.X_OK); } catch {
        note("git would push without the clone's pre-push");
        return false;
      }
      return true;
    },
    async remoteHead(branch) {
      const end = await run([...git([]), "ls-remote", "origin", `refs/heads/${branch}`], GIT_LIMIT_MS, { GIT_TERMINAL_PROMPT: "0" });
      if (end.code !== 0) throw failed("git ls-remote", end);
      // Git also lists a longer name that ends the same way.
      const [id, name] = new TextDecoder().decode(end.stdout).split("\n").map((line) => line.split("\t")).find(([, name]) => name === `refs/heads/${branch}`) ?? [];
      return name === undefined ? null : id!;
    },
    async push(commit, branch, isNew, token) {
      const helper = `!f() { echo username=${owner.ghUser}; echo "password=$SANDBOX_GIT_TOKEN"; }; f`, ref = `refs/heads/${branch}`;
      const end = await run([
        ...git([`credential.https://github.com.helper=${helper}`, `core.hooksPath=${hooksOf(toolClone)}`]),
        // The first push of a run may only make the branch. A later one may only add to it.
        "push", "-q", "--no-follow-tags", ...(isNew ? [`--force-with-lease=${ref}:`] : []),
        // By name, not by address. pre-push leaves out what the refs under refs/remotes/<name>/ hold, and with an address
        // it would read the whole history again.
        "origin", `${commit}:${ref}`,
      ], PUSH_LIMIT_MS, { SANDBOX_GIT_TOKEN: token, GIT_TERMINAL_PROMPT: "0", USERNAME: process.env.USERNAME ?? "", COMPUTERNAME: process.env.COMPUTERNAME ?? "", LC_ALL: "C.UTF-8" });   // for the hook, as in checks.ts
      // Only that much. What git and the hook print can hold the address, a name or the text that was refused.
      if (end.code !== 0) note(`the push ended with ${end.failure ?? `exit ${end.code}`}`);
      return end.code === 0;
    },
    async findPull(branch) {
      // The head is asked for with its owner, so a branch of the same name in a fork is not found.
      const end = await run(["gh", "api", "--method", "GET", `repos/${repo}/pulls`, "-f", `head=${repo.split("/")[0]}:${branch}`, "-f", "state=all", "--jq", ".[] | {number, state, base: .base.ref, head: .head.sha} | @json"],
        GH_LIMIT_MS, { GH_TOKEN: token(), GH_PROMPT_DISABLED: "1" });
      if (end.code !== 0) throw failed("gh api pulls", end);
      const text = new TextDecoder().decode(end.stdout).trim();
      if (text === "") return null;
      let pull: unknown = null;
      // Two pull requests are two documents, which do not parse as one.
      try { pull = parseStrict(new TextEncoder().encode(text)); } catch {}
      const isText = (value: unknown) => typeof value === "string";
      if (!hasShape(pull, { number: (value) => isWhole(value) && value !== 0, state: isText, base: isText, head: (value) => typeof value === "string" && /^[0-9a-f]{40}$/.test(value) }))
        throw new SandboxError("publish-failed", "gh api pulls: not the answer expected");
      const { number, state, base, head } = pull as { number: number; state: string; base: string; head: string };
      // The branch's name holds the run's id, so this is the run's own. Closed, merged or turned to another branch, it gets nothing more.
      if (state !== "open" || base !== DEFAULT_BRANCH) throw new SandboxRefusal("unknown-pr");
      return { number, head };
    },
    // It asks gh for a token itself. The folder is the only one it agrees to run in.
    publishTool: (args) => run([process.execPath, "--cwd", join(publishHome, "work"), join(toolClone, "tools", "publish", "cli.ts"), ...args], PUBLISH_LIMIT_MS, {}, join(publishHome, "work"))
      .then(({ code, stdout }) => ({ code, stdout: new TextDecoder().decode(stdout) })),
  };
}

const NOTHING_KNOWN: CoordinatorLine = {
  run: null, task: null, state: "none", code: "ok", lease: "unreachable", resetOk: null, checkBefore: null, succeeded: 0, refused: 0, spentCents: 0,
  changed: 0, added: 0, diffBytes: 0, paths: [], pr: null, head: null, checks: [], others: 0,
};

async function main(args: string[]): Promise<{ line: string; exit: 0 | 1 | 2 }> {
  let d: Deps | null = null;
  try {
    if (cwdHasAutoloadFile(process.cwd())) throw new SandboxRefusal("cwd");
    requireQuietFetch();
    const command = parseCommand(args);
    requireCurrentCheckout(join(import.meta.dir, "..", ".."), TOOL_REPO, childEnv(process.env));
    const config = loadConfig(command.config), borrowed = readBorrowed(config);
    d = openDeps(config, borrowed, Store.open(config.paths.stateDir));
    const line = command.name === "start" ? await start(d, readTask(join(config.paths.stateDir, "tasks", `${command.task}.json`), command.task), command.pr) : await PLAIN[command.name](d);
    return { line: formatLine(line, borrowed.requiredChecks), exit: command.name === "collect" && line.code !== "ok" ? 2 : 0 };
  } catch (error) {
    const refused = error instanceof SandboxRefusal;
    if (d !== null && !refused) log(d, d.store.read().run, args[0] ?? "", error);
    const line = d === null ? NOTHING_KNOWN : await status(d).catch(() => NOTHING_KNOWN);
    return { line: formatLine({ ...line, code: codeOf(error) }, d?.borrowed.requiredChecks ?? []), exit: refused ? 2 : 1 };
  } finally {
    d?.store.close();
  }
}

if (import.meta.main) {
  // An error that gets out of main would have Bun print it with its text.
  const { line, exit } = await main(process.argv.slice(2)).catch(() => ({ line: formatLine({ ...NOTHING_KNOWN, code: "internal" }, []), exit: 1 }));
  await Bun.write(Bun.stdout, `${line}\n`);
  process.exit(exit);
}
