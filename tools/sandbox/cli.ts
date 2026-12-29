// The runner's command line:
//   bun --cwd <empty folder> <absolute path>/tools/sandbox/cli.ts <start --task <id> [--pr <n>] | collect | status | abandon | clear-failures> --config <absolute path>
// It prints one JSON line (line.ts) and nothing else. Exit codes: 0 done, 2 refused, which includes a collected run that
// failed, 1 anything else. The detail of an error goes to runner.log in the run's folder.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { tcpProbe } from "./broker/probe";
import { loadConfig, readBorrowed, type Borrowed, type SandboxConfig } from "./config";
import { SandboxError, SandboxRefusal } from "./errors";
import { childEnv, cwdHasAutoloadFile, requireCurrentCheckout, requireQuietFetch } from "./guard";
import { formatLine, type CoordinatorLine } from "./line";
import { runBounded } from "./proc";
import { Proxmox } from "./proxmox";
import { openRemote } from "./remote";
import { abandon, clearFailures, codeOf, collect, log, openRepo, parseTask, start, status, type Deps, type Task } from "./runner";
import { Store } from "./store";

const TOOL_REPO = "Cringely/agent-gate";
// Long enough for a key command that has to ask a password manager over the network.
const SECRET_LIMIT_MS = 60_000, MAX_SECRET_BYTES = 4096;

const PLAIN = { collect, status, abandon, "clear-failures": clearFailures };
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

function readTask({ paths }: SandboxConfig, id: string): Task {
  let raw: string;
  try {
    raw = new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(join(paths.stateDir, "tasks", `${id}.json`)));
  } catch {
    throw new SandboxRefusal("task-invalid");
  }
  const task = parseTask(raw);
  if (task.id !== id) throw new SandboxRefusal("task-invalid");
  return task;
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
  return { rollback: async () => (await client()).rollback(), start: async () => (await client()).start(), stop: async () => (await client()).stop() };
}

export function openDeps(config: SandboxConfig, borrowed: Borrowed, store: Store): Deps {
  const { stateDir } = config.paths;
  return {
    config, borrowed, store, proxmox: openProxmox(config), remote: openRemote(config), repo: openRepo(stateDir, `https://github.com/${config.repo}.git`),
    // Never with a longer limit. A device that is off would then read as one that answers, see broker/probe.ts.
    homeProbe: () => tcpProbe(config.probe.host, config.probe.port),
    // No pull request is on file before publish exists, so start refuses a later round before it gets here.
    feedback: async () => { throw new SandboxError("internal", "nothing reads the feedback of a pull request yet"); },
    runDir: (run) => join(stateDir, "runs", run),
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
    const line = command.name === "start" ? await start(d, readTask(config, command.task), command.pr) : await PLAIN[command.name](d);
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
