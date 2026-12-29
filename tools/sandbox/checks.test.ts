import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { holdsToken, runChecks, type CheckInput } from "./checks";
import { SandboxRefusal } from "./errors";
import { childEnv } from "./guard";

// The hooks run for real, from the copies in fixtures/hooks. Each case starts about eight of them.
const LIMIT_MS = 120_000;
const LF = String.fromCharCode(10), CR = String.fromCharCode(13), TAB = String.fromCharCode(9), ZWSP = String.fromCharCode(0x200b);
const NAME = "Zebulon Quagmire", TERM = "moonflower annex", SECOND_TERM = "velvet anvil";
// Put together here, so that no secret scan finds one in this file.
const TOKEN = ["gh", "p_", "0aZ9".repeat(9)].join("");
const OWNER = { gitName: "Fixture Owner", gitEmail: "owner@example.invalid", ghUser: "fixture-owner" };

const ROOT = mkdtempSync(join(tmpdir(), "sandbox-checks-test-"));
afterAll(() => rmSync(ROOT, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
const folder = () => mkdtempSync(join(ROOT, "case-"));

function git(gitDir: string, args: string[], { index, stdin }: { index?: string; stdin?: string } = {}): string {
  const env = childEnv(process.env, {
    GIT_DIR: gitDir, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", ...(index === undefined ? {} : { GIT_INDEX_FILE: index }),
    GIT_AUTHOR_NAME: "Seed", GIT_AUTHOR_EMAIL: "seed@example.invalid", GIT_COMMITTER_NAME: "Seed", GIT_COMMITTER_EMAIL: "seed@example.invalid",
  });
  const p = Bun.spawnSync(["git", ...args], { cwd: ROOT, env, stdin: stdin === undefined ? "ignore" : Buffer.from(stdin), stdout: "pipe", stderr: "pipe" });
  if (p.exitCode !== 0) throw new Error(`git ${args[0]}: ${p.stderr.toString()}`);
  return p.stdout.toString().trim();
}
// The tree of a commit with these files set in it. null takes a file away.
function treeOf(gitDir: string, from: string | null, files: Record<string, string | null>): string {
  const index = join(folder(), "index");
  if (from !== null) git(gitDir, ["read-tree", from], { index });
  for (const [path, content] of Object.entries(files)) {
    if (content === null) git(gitDir, ["update-index", "--index-info"], { index, stdin: `0 ${"0".repeat(40)}${TAB}${path}${LF}` });
    else git(gitDir, ["update-index", "--add", "--cacheinfo", `100644,${git(gitDir, ["hash-object", "-w", "--stdin"], { stdin: content })},${path}`], { index });
  }
  return git(gitDir, ["write-tree"], { index });
}
const commitOf = (gitDir: string, tree: string, ...parents: string[]) => git(gitDir, ["commit-tree", tree, ...parents.flatMap((p) => ["-p", p])], { stdin: `seed${LF}` });

// A bare repository with one commit. Its HEAD names a branch that does not exist, as in the runner's own clone. Each case
// works on a copy.
const SEED = join(folder(), "clone.git");
git(SEED, ["init", "-q", "--bare", "-b", "none"]);
const BASE = commitOf(SEED, treeOf(SEED, null, { "docs/a.md": `one${LF}`, "docs/old.md": `old${LF}` }));
git(SEED, ["update-ref", "refs/heads/trunk", BASE]);

const HOOKS = join(import.meta.dir, "fixtures", "hooks");
// The fixture hooks, with other lines in one of them. A null leaves that file out.
function hooksWith(name: string, change: ((old: string) => string) | null): string {
  const hooks = join(folder(), "hooks");
  cpSync(HOOKS, hooks, { recursive: true });
  const old = readFileSync(join(hooks, name), "utf8");
  if (change === null) rmSync(join(hooks, name)); else writeFileSync(join(hooks, name), change(old));
  return hooks;
}
const homeWith = (identity: string | null) => {
  const home = folder();
  if (identity !== null) writeFileSync(join(home, ".claude-account-identity.json"), identity);
  return home;
};
const termsWith = (list: unknown) => {
  const file = join(folder(), "terms.json");
  writeFileSync(file, JSON.stringify(list));
  return file;
};
const HOME = homeWith(JSON.stringify({ names: [NAME], emails: ["zq@example.invalid"] }));
const TERMS = termsWith({ terms: [TERM, SECOND_TERM] });

type Case = Partial<Omit<CheckInput, "tree">> & { files?: Record<string, string | null> };
function inputOf({ files = { "docs/a.md": `two${LF}` }, ...rest }: Case = {}): CheckInput {
  const gitDir = join(folder(), "clone.git");
  cpSync(SEED, gitDir, { recursive: true });
  const parent = rest.parent ?? BASE;
  return {
    hooks: HOOKS, gitDir, base: BASE, parent, tree: treeOf(gitDir, parent, files), paths: Object.keys(files), branch: "sandbox/harness-123-0123456789ab",
    title: "docs: describe the example pattern", body: "It was missing.", owner: OWNER, termsFile: TERMS, identityHome: HOME, ...rest,
  };
}
async function codeOf(input: CheckInput): Promise<string> {
  try {
    return (await runChecks(input)).commit === "" ? "no commit" : "ok";
  } catch (error) {
    if (error instanceof SandboxRefusal) return error.code;
    throw error;
  }
}
async function withEnv<T>(changes: Record<string, string>, run: () => Promise<T>): Promise<T> {
  const old = Object.fromEntries(Object.keys(changes).map((name) => [name, process.env[name]]));
  Object.assign(process.env, changes);
  try {
    return await run();
  } finally {
    for (const [name, value] of Object.entries(old)) if (value === undefined) delete process.env[name]; else process.env[name] = value;
  }
}

describe("the commit", () => {
  test("a clean tree becomes a commit of the owner on the parent, with the title as its message", async () => {
    // One file changed, one new, one gone.
    const input = inputOf({ files: { "docs/a.md": `two${LF}`, "docs/new.md": `new${LF}`, "docs/old.md": null } });
    const { commit } = await runChecks(input);
    const who = `${OWNER.gitName} <${OWNER.gitEmail}>`;
    expect(git(input.gitDir, ["log", "-1", "--format=%an <%ae>|%cn <%ce>|%P|%T|%B", commit])).toBe([who, who, BASE, input.tree, input.title].join("|"));
  }, LIMIT_MS);

  test("a second round is judged against base and stands on the pull request's head", async () => {
    const input = inputOf();
    const parent = commitOf(input.gitDir, input.tree, BASE);
    const tree = treeOf(input.gitDir, parent, { "docs/b.md": `three${LF}` });
    const { commit } = await runChecks({ ...input, parent, tree, paths: ["docs/b.md", "docs/a.md"] });
    expect(git(input.gitDir, ["log", "-1", "--format=%P|%T", commit])).toBe(`${parent}|${tree}`);
    // What only the first round changed is read again as well.
    const named = treeOf(input.gitDir, BASE, { "docs/a.md": `by ${NAME}${LF}` });
    const bad = commitOf(input.gitDir, named, BASE);
    expect(await codeOf({ ...input, parent: bad, tree: treeOf(input.gitDir, bad, { "docs/b.md": `three${LF}` }), paths: ["docs/a.md", "docs/b.md"] })).toBe("identity");
  }, LIMIT_MS);
});

describe("what is refused", () => {
  const branch = (text: string) => `sandbox/${text.replace(" ", "-")}-0123456789ab`;
  // A name whose branch form needs no space.
  const oneWord = () => ({ identityHome: homeWith(JSON.stringify({ names: ["Quagmire"], emails: [] })), termsFile: termsWith({ terms: ["moonflower"] }) });
  const cases: [string, () => Case, string][] = [
    ["a token in a file", () => ({ files: { "docs/a.md": `x ${TOKEN}${LF}` } }), "secret"],
    ["a token in the body", () => ({ body: `See ${TOKEN}.` }), "secret"],
    ["a token in the title", () => ({ title: `docs: ${TOKEN}` }), "secret"],
    ["the name in a file", () => ({ files: { "docs/a.md": `by ${NAME}${LF}` } }), "identity"],
    ["the name in a path", () => ({ ...oneWord(), files: { "docs/quagmire.md": `x${LF}` } }), "identity"],
    ["the name in the branch", () => ({ ...oneWord(), branch: branch("quagmire") }), "identity"],
    ["the name in the title", () => ({ title: `docs: thank ${NAME}` }), "identity"],
    ["a term in a file", () => ({ files: { "docs/a.md": `the ${SECOND_TERM}${LF}` } }), "term"],
    ["a term in the title", () => ({ title: `docs: the ${TERM}` }), "term"],
    ["a term in the body", () => ({ body: `For the ${TERM.toUpperCase()}.` }), "term"],
    ["a term in the body, split by a hidden character", () => ({ body: `For the moon${ZWSP}flower annex.` }), "term"],
    ["a term in the branch", () => ({ ...oneWord(), branch: branch("moonflower") }), "term"],
    ["a closing keyword in the title", () => ({ title: "fix #12" }), "closing-keyword"],
    ["a session line as the title", () => ({ title: "Claude-Session: made-up" }), "attribution"],
    // commit-msg skips a line that starts like this, and git keeps it.
    ["a session line as the title, behind a comment sign", () => ({ title: "# Claude-Session: made-up" }), "attribution"],
    ["a list of paths that leaves a file out", () => ({ files: { "docs/a.md": `two${LF}`, "docs/b.md": `x${LF}` }, paths: ["docs/a.md"] }), "path-mismatch"],
    ["a list of paths with one too many", () => ({ files: { "docs/a.md": `two${LF}` }, paths: ["docs/a.md", "docs/b.md"] }), "path-mismatch"],
  ];
  test.each(cases)("%s", async (_, given, code) => {
    expect(await codeOf(inputOf(given()))).toBe(code);
  }, LIMIT_MS);

  test("the login name of the machine in a file", async () => {
    const input = inputOf({ files: { "docs/a.md": `by quagmire-login${LF}` } });
    expect(await withEnv({ USERNAME: "quagmire-login" }, () => codeOf(input))).toBe("identity");
  }, LIMIT_MS);
});

// Each built from parts. The patterns are those of pre-commit, where the fixture holds them.
describe("tokens", () => {
  const many = (n: number) => "0aZ9".repeat(n), upper = "A1B2".repeat(4), dashes = "-".repeat(5);
  const tokens: [string, string][] = [
    ["GitHub", ["gh", "s_", many(9)].join("")], ["GitHub, fine-grained", ["github", "_pat_", many(15)].join("")], ["AWS", ["AK", "IA", upper].join("")],
    ["Slack", ["xo", "xb-", many(3)].join("")], ["Anthropic", ["sk-", "ant-", many(5)].join("")], ["OpenAI", ["sk-", "proj-", many(5)].join("")],
    ["Google", ["AI", "za", many(9)].join("").slice(0, 39)], ["Stripe", ["sk_", "live_", many(6)].join("")], ["npm", ["np", "m_", many(9)].join("")],
    ["1Password", ["ops", "_eyJ", many(5)].join("")], ["a private key", [dashes, "BEGIN OPENSSH ", "PRIVATE KEY", dashes, CR, LF, "x"].join("")],
    ["a private key on one line", [dashes, "BEGIN ", "PRIVATE KEY", dashes, String.fromCharCode(92), "n", many(5)].join("")],
    ["GitHub, split by a hidden character", ["gh", "p_", ZWSP, many(9)].join("")],
  ];
  test.each(tokens)("%s", (_, token) => {
    expect(holdsToken(`x ${token}`)).toBe(true);
    expect(holdsToken(`x ${token.slice(0, 9)}`)).toBe(false);
  });
  test("a sentence about a key header is no key", () => {
    expect(holdsToken(`A file with ${dashes}BEGIN PRIVATE KEY${dashes} in it.`)).toBe(false);
  });
});

describe("a check that does not work", () => {
  test.each(["pre-commit", "commit-msg", "pre-push"])("a %s that passes everything", async (name) => {
    expect(await codeOf(inputOf({ hooks: hooksWith(name, () => `exit 0${LF}`) }))).toBe("canary-missed");
  }, LIMIT_MS);

  test("hooks that refuse for another reason than the planted one", async () => {
    // Without its library pre-commit ends with 1 every time.
    expect(await codeOf(inputOf({ hooks: hooksWith("identity-patterns.sh", null) }))).toBe("canary-missed");
    expect(await codeOf(inputOf({ hooks: join(folder(), "missing") }))).toBe("canary-missed");
  }, LIMIT_MS);

  // These hooks work on the throwaway repository and go wrong on the real one.
  const wrongOnClone = (name: string, code: number) => hooksWith(name, (old) => old.replace(LF, `${LF}case "$GIT_DIR" in *clone.git) exit ${code};; esac${LF}`));
  test.each([["pre-commit", 1, "secret"], ["pre-commit", 3, "check-setup"], ["commit-msg", 3, "check-setup"], ["pre-push", 1, "check-setup"]] as const)(
    "a %s that ends with %d and does not say why", async (name, end, code) => {
      expect(await codeOf(inputOf({ hooks: wrongOnClone(name, end) }))).toBe(code);
    }, LIMIT_MS);

  const setups: [string, () => Case][] = [
    ["an empty identity file", () => ({ identityHome: homeWith("") })],
    ["an identity file that names nobody", () => ({ identityHome: homeWith(JSON.stringify({ names: [], emails: ["zq@example.invalid"] })) })],
    ["no identity file", () => ({ identityHome: homeWith(null) })],
    ["no term list", () => ({ termsFile: join(folder(), "terms.json") })],
    ["a term list without terms", () => ({ termsFile: termsWith({ terms: [] }) })],
  ];
  test.each(setups)("%s", async (_, given) => {
    expect(await codeOf(inputOf(given()))).toBe("check-setup");
  }, LIMIT_MS);

  test("a clone whose config cannot be written", async () => {
    const input = inputOf();
    writeFileSync(join(input.gitDir, "config.lock"), "");
    expect(await codeOf(input)).toBe("check-setup");
  }, LIMIT_MS);

  test("a clone that lacks the parent", async () => {
    const input = inputOf();
    expect(await codeOf({ ...input, parent: "1".repeat(40) })).toBe("check-setup");
  }, LIMIT_MS);

  test("a first term that holds a listed name does not stop the canaries", async () => {
    expect(await codeOf(inputOf({ termsFile: termsWith({ terms: [`${NAME} archive`, TERM] }) }))).toBe("ok");
  }, LIMIT_MS);
});

describe("what a hook gets", () => {
  test("no variable of the parent beyond the short list", async () => {
    const hooks = hooksWith("pre-commit", (old) => old.replace(LF, `${LF}env > "$(dirname -- "$0")/../env"${LF}`));
    const secret = ["made", "up", "value"].join("-");
    expect(await withEnv({ GH_TOKEN: secret, GIT_CONFIG_PARAMETERS: "'core.x'='y'" }, () => codeOf(inputOf({ hooks })))).toBe("ok");
    const env = readFileSync(join(hooks, "..", "env"), "utf8");
    expect(env).toContain("GIT_DIR=");
    expect(env).not.toContain(secret);
    expect(env).not.toContain("GIT_CONFIG_PARAMETERS");
  }, LIMIT_MS);

  // pre-commit writes changed markdown to a temporary folder and opens it with Vale. For that it needs vale on its PATH
  // and a config under the home.
  test("a vale on PATH never starts", async () => {
    const bin = folder(), marker = join(folder(), "marker"), home = homeWith(JSON.stringify({ names: [NAME], emails: [] }));
    writeFileSync(join(bin, "vale"), `#!/bin/sh${LF}echo ran > '${marker.replaceAll("\\", "/")}'${LF}`);
    chmodSync(join(bin, "vale"), 0o755);
    const kit = join(home, ".claude", "tools", "prose-lint", ".vale.ini");
    mkdirSync(dirname(kit), { recursive: true });
    writeFileSync(kit, "");
    const code = await withEnv({ PATH: `${bin}${delimiter}${process.env.PATH}` }, () => codeOf(inputOf({ identityHome: home })));
    expect(code).toBe("ok");
    expect(existsSync(marker)).toBe(false);
  }, LIMIT_MS);

  // On Windows the folders come from git itself, and a test cannot put a file there.
  test.skipIf(process.platform === "win32")("a vale beside git, which cannot be left off PATH", async () => {
    const bin = folder();
    symlinkSync(Bun.which("git")!, join(bin, "git"));
    writeFileSync(join(bin, "vale"), "");
    expect(await withEnv({ PATH: `${bin}${delimiter}${process.env.PATH}` }, () => codeOf(inputOf()))).toBe("check-setup");
  }, LIMIT_MS);
});
