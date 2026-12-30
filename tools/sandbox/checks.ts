// The checks a change passes before it is pushed. The git hooks of the operator's own clone do most of it. A fresh clone
// has none of them, and each one passes in silence when something it needs is missing. So a hook's word counts only
// after it has caught a planted fault in the same run, with the same environment.
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Code } from "./codes";
import type { Borrowed } from "./config";
import { SandboxRefusal } from "./errors";
import { stripHidden } from "./gate/gate";
import { childEnv, containsTerm, holdsToken, loadTerms, plain, searched } from "./guard";
import { isRecord } from "./json";
import { runBounded } from "./proc";

// base is the default branch commit the gate judged the change against, and paths is the gate's whole list. parent is
// the commit the new one stands on. In a later round that is the pull request's head.
export interface CheckInput { hooks: string; gitDir: string; tree: string; base: string; parent: string; paths: string[]; branch: string; title: string; body: string; owner: Borrowed["owner"]; termsFile: string; identityHome: string }

const ASK_LIMIT_MS = 10_000, GIT_LIMIT_MS = 60_000, HOOK_LIMIT_MS = 600_000, MAX_OUTPUT = 1_048_576, MAX_FILE = 16_777_216;
const TERMS_KEY = "harness.personalTermsFile";
const bytes = (text: string) => new TextEncoder().encode(text);

// The words each hook prints with a refusal, from core/claude/hooks in agent-harness-core at
// bb50244ced89f4c20fc330210d4b18eb76c03171.
const WORDS: readonly [string, Code][] = [
  ["carries an identifying string", "identity"],
  ["carries a term from the personal-terms list", "term"],
  ["carries a provider-shaped token or a private key", "secret"],
  ["commit-msg: refused.", "attribution"],
];
type Said = Code | "unexplained";   // "ok", the class of the hit, or a refusal without any of these words

// The pattern of tools/pr-review/premerge.ts in agent-harness-core. runner.ts checks a task with a wider one.
const CLOSING_KEYWORD_RE =
  /(close[sd]?|fix(e[sd])?|resolve[sd]?)[ \t]*:?[ \t]*(?:(?:[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+)?#|https?:\/\/github\.com\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+\/(?:issues|pull)\/)[0-9]+/i;

const setup = () => new SandboxRefusal("check-setup");

// The first name and the first email the hooks look for. A file that lacks either is refused, although the hooks take one with only
// one of the two, because a misspelt key would then look like a clean change.
function firstListed(home: string): { name: string; email: string } {
  try {
    const file: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(join(home, ".claude-account-identity.json"))));
    const first = (list: unknown) => (Array.isArray(list) ? list.find((entry): entry is string => typeof entry === "string" && entry.trim() !== "") : undefined);
    if (isRecord(file)) {
      const name = first(file.names), email = first(file.emails);
      if (name !== undefined && email !== undefined) return { name, email };
    }
  } catch {}
  throw setup();
}

// The shell, and the folders a hook finds git and its tools in. Nothing else of this process's PATH gets there, because
// pre-commit opens changed markdown with Vale when it finds it. On Windows both come with git, and test/posix-sh.ts
// finds that shell the same way.
async function hookTools(): Promise<{ git: string; sh: string; path: string }> {
  const which = (name: string) => Bun.which(name, { PATH: process.env.PATH ?? "" });
  const git = which("git");
  if (git === null) throw setup();
  let sh = which("sh"), folders = [dirname(git), "/usr/bin", "/bin"];
  if (process.platform === "win32") {
    const end = await runBounded([git, "--exec-path"], { cwd: tmpdir(), env: childEnv(process.env), timeoutMs: ASK_LIMIT_MS, maxBytes: MAX_OUTPUT });
    if (end.failure !== null || end.code !== 0) throw setup();
    const core = new TextDecoder().decode(end.stdout).trim();
    const root = core.replace(/[\\/](?:mingw\d*|usr|clang\d*)[\\/]libexec[\\/]git-core[\\/]?$/i, "");
    sh = join(root, "usr", "bin", "sh.exe");
    folders = [dirname(sh), join(core, "..", "..", "bin")];
  }
  if (sh === null || !existsSync(sh)) throw setup();
  // A folder that holds both cannot be left out.
  if (folders.some((folder) => existsSync(join(folder, "vale")) || existsSync(join(folder, "vale.exe")))) throw setup();
  return { git, sh, path: folders.join(process.platform === "win32" ? ";" : ":") };
}

export async function runChecks(i: CheckInput): Promise<{ commit: string }> {
  const { name, email } = firstListed(i.identityHome), list = loadTerms(i.termsFile);
  if (!list.ok) throw setup();
  // The hooks search for a term letter by letter, so a blank around it or a hidden character would hide the bare word
  // from them, and so would two blanks in it. They get a list of their own without those. It lies in the clone, because the push
  // runs pre-push again.
  const terms = [...new Set(list.terms.flatMap((term) => [stripHidden(term).trim(), plain(term)]))], termsFile = join(i.gitDir, "sandbox-terms.json"), tools = await hookTools();
  const dir = mkdtempSync(join(tmpdir(), "sandbox-checks-"));

  const now = `@${Math.floor(Date.now() / 1000)} +0000`;
  const envFor = (gitDir: string, index: string) => childEnv(process.env, {
    PATH: tools.path, HOME: i.identityHome, USERPROFILE: i.identityHome,
    // The hooks look for these two as well. Left empty, a hook asks the machine itself.
    USERNAME: process.env.USERNAME ?? "", COMPUTERNAME: process.env.COMPUTERNAME ?? "",
    // As Git for Windows starts a hook.
    LC_ALL: "C.UTF-8",
    GIT_DIR: gitDir, GIT_INDEX_FILE: join(dir, index), GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_NO_REPLACE_OBJECTS: "1", GIT_TERMINAL_PROMPT: "0",
    // In UTC, because a commit shows the time zone of the machine that made it.
    GIT_AUTHOR_DATE: now, GIT_COMMITTER_DATE: now,
    GIT_AUTHOR_NAME: i.owner.gitName, GIT_AUTHOR_EMAIL: i.owner.gitEmail, GIT_COMMITTER_NAME: i.owner.gitName, GIT_COMMITTER_EMAIL: i.owner.gitEmail,
  });
  type Env = ReturnType<typeof envFor>;
  async function git(env: Env, args: string[], stdin?: string, maxBytes = MAX_OUTPUT): Promise<string> {
    const end = await runBounded([tools.git, ...args], { cwd: dir, env, stdin: stdin === undefined ? undefined : bytes(stdin), timeoutMs: GIT_LIMIT_MS, maxBytes });
    if (end.failure !== null || end.code !== 0) throw setup();
    return new TextDecoder().decode(end.stdout).replace(/\n$/, "");
  }
  async function hook(env: Env, name: string, args: string[] = [], stdin?: string): Promise<Said> {
    const end = await runBounded([tools.sh, `${i.hooks.replaceAll("\\", "/")}/${name}`, ...args], { cwd: dir, env, stdin: stdin === undefined ? undefined : bytes(stdin), timeoutMs: HOOK_LIMIT_MS, maxBytes: MAX_OUTPUT });
    if (end.failure !== null || (end.code !== 0 && end.code !== 1)) throw setup();
    if (end.code === 0) return "ok";
    const text = new TextDecoder().decode(end.stderr);
    return WORDS.find(([words]) => text.includes(words))?.[1] ?? "unexplained";
  }
  // Without the key, the hooks skip the terms in silence.
  async function setTerms(env: Env): Promise<void> {
    await git(env, ["config", "--local", TERMS_KEY, termsFile]);
    if ((await git(env, ["config", "--local", "--type=path", "--get", TERMS_KEY])) !== termsFile) throw setup();
  }
  // commit-msg skips lines that start with "#" or two spaces, and git keeps them here, so it reads the message again without.
  async function commitMsg(env: Env, file: string, message: string): Promise<Said> {
    writeFileSync(join(dir, file), `${message}\n${message.replace(/^[#\s]+/, "")}\n`);
    return hook(env, "commit-msg", [join(dir, file).replaceAll("\\", "/")]);
  }
  const prePush = (env: Env, branch: string, commit: string, parent: string) =>
    hook(env, "pre-push", ["origin", ""], `refs/heads/${branch} ${commit} refs/heads/${branch} ${parent}\n`);

  // Gives back what tells whether a text that no commit holds is clean, by the search of pre-push that is proved here.
  async function canaries(): Promise<(text: string) => Promise<Said>> {
    const repo = join(dir, "canary.git"), main = envFor(repo, "canary.index");
    await git(main, ["init", "-q", "--bare", repo]);
    await setTerms(main);
    const empty = await git(main, ["hash-object", "-t", "tree", "-w", "--stdin"], "");
    const base = await git(main, ["commit-tree", empty], "canary\n");
    await git(main, ["update-ref", "--no-deref", "HEAD", base]);
    const staged = async (index: string, text: string) => {
      const env = envFor(repo, index), blob = await git(env, ["hash-object", "-w", "--stdin"], `x ${text} x\n`);
      await git(env, ["update-index", "--add", "--cacheinfo", `100644,${blob},canary.txt`]);
      return hook(env, "pre-commit");
    };
    // The hook looks for names, emails and the names of the login and the machine first, so a term that holds one of them
    // proves nothing about the terms, and the next one is planted. Any other answer counts. After "ok" above all, no
    // later term may make up for the one that got through.
    const plantTerm = async (): Promise<Said> => {
      for (const term of terms) {
        const said = await staged("term.index", term);
        if (said !== "identity") return said;
      }
      return "identity";
    };
    const asMessage = async (text: string) => prePush(main, "canary", await git(main, ["commit-tree", "-p", base, empty], `${text}\n`), base);
    const planted: [Code, Promise<Said>][] = [
      ["secret", staged("token.index", ["gh", "p_", "0aZ9".repeat(9)].join(""))],
      ["identity", staged("name.index", name)],
      ["identity", staged("email.index", email)],
      ["term", plantTerm()],
      ["attribution", commitMsg(main, "canary-message", `docs: canary\n\nClaude-Session: ${"0".repeat(8)}`)],
      ["identity", asMessage(`canary ${name}`)],
    ];
    // All of them end before the folder is removed.
    const caught = await Promise.allSettled(planted.map(([, said]) => said));
    if (caught.some((end, n) => end.status === "rejected" || end.value !== planted[n]![0])) throw new SandboxRefusal("canary-missed");
    return asMessage;
  }

  try {
    try {
      writeFileSync(termsFile, JSON.stringify({ terms }), { mode: 0o600 });
    } catch {
      throw setup();
    }
    const asMessage = await canaries();

    const env = envFor(i.gitDir, "index");
    await setTerms(env);
    await git(env, ["update-ref", "--no-deref", "HEAD", i.base]);
    await git(env, ["read-tree", i.tree]);
    const staged = (await git(env, ["diff", "--cached", "--name-only", "--no-renames", "-z"])).split("\0").filter((path) => path !== "");
    if (staged.sort().join("\0") !== [...i.paths].sort().join("\0")) throw new SandboxRefusal("path-mismatch");

    const refuse = (said: Said, unexplained: Code) => {
      if (said !== "ok") throw new SandboxRefusal(said === "unexplained" ? unexplained : said);
    };
    refuse(await hook(env, "pre-commit"), "secret");
    const commit = await git(env, ["commit-tree", "-p", i.parent, i.tree], `${i.title}\n`);
    refuse(await commitMsg(env, "message", i.title), "attribution");
    refuse(await prePush(env, i.branch, commit, i.parent), "check-setup");

    // No hook sees the body on its way out, and the hooks saw the rest only as it is written, line by line. After the push it is too
    // late to find a name. A branch and a path hold no blanks, so a name of two words stands there with another sign between them.
    const named = [i.branch, ...i.paths], texts = [i.title, i.body, ...named, ...named.map((text) => text.replace(/[-_./]+/g, " "))].flatMap(searched);
    const files: string[] = [];
    for (const path of (await git(env, ["diff", "--cached", "--name-only", "--no-renames", "--diff-filter=d", "-z"])).split("\0").filter((path) => path !== ""))
      files.push(...searched(await git(env, ["cat-file", "blob", `${i.tree}:${path}`], undefined, MAX_FILE)));
    refuse(await asMessage([...texts, ...files].join("\n")), "check-setup");
    // The terms and tokens are looked for here without hidden characters in between. pre-commit looks for no token in a path, and
    // for the ones in a file its word is enough, because it lets one example key through.
    const listed = list.terms.flatMap(searched);
    if ([...texts, ...files].some((text) => listed.some((term) => containsTerm(text, term)))) throw new SandboxRefusal("term");
    if (texts.some(holdsToken)) throw new SandboxRefusal("secret");
    if (CLOSING_KEYWORD_RE.test(i.title)) throw new SandboxRefusal("closing-keyword");
    return { commit };
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}
