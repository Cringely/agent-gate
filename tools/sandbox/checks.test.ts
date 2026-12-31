import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { checkTexts, runChecks, type CheckInput } from "./checks";
import { openPublishTools } from "./cli";
import type { Borrowed, SandboxConfig } from "./config";
import { SandboxRefusal } from "./errors";
import { childEnv } from "./guard";

// The hooks run for real, from the copies in fixtures/hooks. Each case starts about eight of them.
const LIMIT_MS = 120_000;
const LF = String.fromCharCode(10), CR = String.fromCharCode(13), TAB = String.fromCharCode(9), ZWSP = String.fromCharCode(0x200b);
const NAME = "Zebulon Quagmire", EMAIL = "zq@example.invalid", TERM = "moonflower annex", SECOND_TERM = "velvet anvil";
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
const HOME = homeWith(JSON.stringify({ names: [NAME], emails: [EMAIL] }));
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
async function codeOf(input: CheckInput, noted: string[] = []): Promise<string> {
  try {
    return (await runChecks(input, (what) => noted.push(what))).commit === "" ? "no commit" : "ok";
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
    // Without the time zone of the machine. This can fail only where that is not UTC.
    expect(git(input.gitDir, ["log", "-1", "--format=%ad|%cd", "--date=format:%z", commit])).toBe("+0000|+0000");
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

  // The parent is public already, and no later round could take a name out of its message.
  test("only the commits after the parent are judged as a push", async () => {
    const input = inputOf();
    const parent = git(input.gitDir, ["commit-tree", input.tree, "-p", BASE], { stdin: `docs: thank ${NAME}${LF}` });
    expect(await codeOf({ ...input, parent, tree: treeOf(input.gitDir, parent, { "docs/b.md": `three${LF}` }), paths: ["docs/a.md", "docs/b.md"] })).toBe("ok");
  }, LIMIT_MS);
});

describe("what is refused", () => {
  const branch = (text: string) => `sandbox/${text.replace(" ", "-")}-0123456789ab`;
  // The same letters from the block of full-width forms. The blank stays.
  const wide = (text: string) => text.replace(/[!-~]/g, (letter) => String.fromCharCode(letter.charCodeAt(0) + 0xfee0));
  // A name whose branch form needs no space.
  const oneWord = () => ({ identityHome: homeWith(JSON.stringify({ names: ["Quagmire"], emails: [EMAIL] })), termsFile: termsWith({ terms: ["moonflower"] }) });
  const cases: [string, () => Case, string][] = [
    ["a token in a file", () => ({ files: { "docs/a.md": `x ${TOKEN}${LF}` } }), "secret"],
    ["a token in the body", () => ({ body: `See ${TOKEN}.` }), "secret"],
    ["a token in the title", () => ({ title: `docs: ${TOKEN}` }), "secret"],
    ["a token in the branch", () => ({ branch: `sandbox/${TOKEN}-0123456789ab` }), "secret"],
    ["the name in a file", () => ({ files: { "docs/a.md": `by ${NAME}${LF}` } }), "identity"],
    ["the name in a path", () => ({ ...oneWord(), files: { "docs/quagmire.md": `x${LF}` } }), "identity"],
    ["the name in the branch", () => ({ ...oneWord(), branch: branch("quagmire") }), "identity"],
    ["the name in the title", () => ({ title: `docs: thank ${NAME}` }), "identity"],
    ["the name in the body", () => ({ body: `It was missing.${LF}${LF}Thanks to ${NAME.toUpperCase()}.` }), "identity"],
    ["the name in the body, split by a hidden character", () => ({ body: `Thanks to Zebu${ZWSP}lon Quagmire.` }), "identity"],
    ["the name in the title, with two blanks", () => ({ title: `docs: thank ${NAME.replace(" ", "  ")}` }), "identity"],
    ["the name in the title, with a no-break space", () => ({ title: `docs: thank ${NAME.replace(" ", String.fromCharCode(0xa0))}` }), "identity"],
    ["the name in the title, in wide letters", () => ({ title: `docs: thank ${wide(NAME)}` }), "identity"],
    ["the name in the body, over two lines", () => ({ body: `Thanks to ${NAME.replace(" ", LF)}.` }), "identity"],
    ["a listed email in the body, in wide letters", () => ({ body: `Ask ${wide(EMAIL)}.` }), "identity"],
    ["a term in the title, with two blanks", () => ({ title: `docs: the ${TERM.replace(" ", "  ")}` }), "term"],
    ["a term in the body, over two lines", () => ({ body: `For the ${TERM.replace(" ", LF)}.` }), "term"],
    ["a term in the title, split by a line separator", () => ({ title: `docs: the ${TERM.replace(" ", String.fromCharCode(0x2028))}` }), "term"],
    ["the name in the body, split by a line separator", () => ({ body: `Thanks to ${NAME.replace(" ", String.fromCharCode(0x2028))}.` }), "identity"],
    ["the name in a file, over two lines", () => ({ files: { "docs/a.md": `by ${NAME.replace(" ", LF)}${LF}` } }), "identity"],
    ["the name in a file, with two blanks", () => ({ files: { "docs/new.md": `by ${NAME.replace(" ", "  ")}${LF}` } }), "identity"],
    ["a term in a file, over two lines", () => ({ files: { "docs/a.md": `for the ${TERM.replace(" ", LF)}${LF}`, "docs/old.md": null } }), "term"],
    ["a term in a file, in wide letters", () => ({ files: { "docs/a.md": `for the ${wide(TERM)}${LF}` } }), "term"],
    ["the name in the branch, with a hyphen", () => ({ branch: branch(NAME.toLowerCase()) }), "identity"],
    ["a term in the branch, with a hyphen", () => ({ branch: branch(TERM) }), "term"],
    ["the name in a path, with a hyphen", () => ({ files: { [`docs/${NAME.toLowerCase().replace(" ", "-")}.md`]: `x${LF}` } }), "identity"],
    ["a term in a path, as two folders", () => ({ files: { [`${TERM.replace(" ", "/")}/a.md`]: `x${LF}` } }), "term"],
    ["a token in a path", () => ({ files: { [`docs/${TOKEN}.md`]: `x${LF}` } }), "secret"],
    ["a listed email in the body", () => ({ body: `Ask ${EMAIL}.` }), "identity"],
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

describe("texts without a change", () => {
  const look = async (texts: string[], named: string[] = [], more = {}) => {
    try { await checkTexts({ hooks: HOOKS, owner: OWNER, termsFile: TERMS, identityHome: HOME, ...more }, texts, named); return "ok"; } catch (error) { if (error instanceof SandboxRefusal) return error.code; throw error; }
  };
  test("clean ones pass, and nothing stays behind", async () => {
    // A temporary folder of its own, because another run of the checks may be going on in the usual one.
    const dir = folder();
    expect(await withEnv({ TMPDIR: dir, TEMP: dir, TMP: dir }, () => look(["Describe it.", ""], ["harness-123", "docs/a.md"]))).toBe("ok");
    expect(readdirSync(dir)).toEqual([]);
  }, LIMIT_MS);
  test.each<[string, string[], string[], string]>([
    ["a name over two lines", [`Ask ${NAME.replace(" ", LF)}.`], [], "identity"], ["an email", [`Ask ${EMAIL}.`], [], "identity"], ["a name with a hyphen in an id", [], ["thank-zebulon-quagmire"], "identity"],
    ["a term in a path", [], [`docs/${TERM.replace(" ", "/")}.md`], "term"], ["a token", [`x ${TOKEN}`], [], "secret"],
  ])("%s refuses", async (_name, texts, named, code) => expect(await look(texts, named)).toBe(code), LIMIT_MS);
  test("hooks that find nothing refuse, whatever the texts hold", async () => {
    expect(await look(["Describe it."], [], { hooks: hooksWith("pre-push", () => `exit 0${LF}`) })).toBe("canary-missed");
  }, LIMIT_MS);
});

describe("a check that does not work", () => {
  test.each(["pre-commit", "commit-msg", "pre-push"])("a %s that passes everything", async (name) => {
    expect(await codeOf(inputOf({ hooks: hooksWith(name, () => `exit 0${LF}`) }))).toBe("canary-missed");
  }, LIMIT_MS);

  // Each breaks one of the three searches and leaves the others working, so only the fault planted for it can tell.
  test.each([
    ["tokens", `if printf '%s\\n' "$secret_hits" | secret_unallowed_hit; then`],
    ["names", `if identity_match "$identity_body"; then`],
    ["terms", `if [ "$personal_terms_rc" -eq 0 ]; then`],
  ])("a pre-commit that no longer finds %s", async (_, search) => {
    const hooks = hooksWith("pre-commit", (old) => {
      expect(old.split(search).length).toBe(2);
      return old.replace(search, "if false; then");
    });
    expect(await codeOf(inputOf({ hooks }))).toBe("canary-missed");
  }, LIMIT_MS);

  // One leaves out a text with an address in it, and the other looks at no other text.
  test.each([
    ["pre-commit", `if identity_match "$identity_body"; then`, `if case "$identity_body" in *@*) false;; *) identity_match "$identity_body";; esac; then`],
    ["pre-push", `&& identity_match "$identity_messages"; then`, `&& case "$identity_messages" in *@*) false;; *) identity_match "$identity_messages";; esac; then`],
  ])("a %s that no longer finds emails, or finds nothing else", async (name, search, instead) => {
    for (const change of [instead, instead.replace("*@*) false;; *)", "*@*)").replace(";; esac", ";; *) false;; esac")]) {
      const hooks = hooksWith(name, (old) => {
        expect(old.split(search).length).toBe(2);
        return old.replace(search, () => change);
      });
      expect(await codeOf(inputOf({ hooks }))).toBe("canary-missed");
    }
  }, LIMIT_MS);

  // No term is planted for pre-push, so the texts are searched here as well.
  test("a pre-push that no longer finds terms does not let one through", async () => {
    const hooks = hooksWith("pre-push", (old) => old.replace(`if [ "$personal_terms_state" -eq 0 ]; then`, "if false; then"));
    expect(readFileSync(join(hooks, "pre-push"), "utf8")).toContain("if false; then");
    expect(await codeOf(inputOf({ hooks, body: `For the ${TERM}.` }))).toBe("term");
  }, LIMIT_MS);

  test("a hook that prints without end", async () => {
    const hooks = hooksWith("pre-commit", (old) => old.replace(LF, `${LF}case "$GIT_DIR" in *clone.git) yes;; esac${LF}`));
    expect(await codeOf(inputOf({ hooks }))).toBe("check-setup");
  }, LIMIT_MS);

  test("hooks that refuse for another reason than the planted one", async () => {
    // Without its library pre-commit ends with 1 every time.
    expect(await codeOf(inputOf({ hooks: hooksWith("identity-patterns.sh", null) }))).toBe("canary-missed");
    expect(await codeOf(inputOf({ hooks: join(folder(), "missing") }))).toBe("canary-missed");
  }, LIMIT_MS);

  // The library is there, so only the missing words tell these refusals from the one the canary waits for.
  test.each([
    ["pre-commit", (old: string) => old.replace(`if printf '%s\\n' "$secret_hits" | secret_unallowed_hit; then`, "$&\n  exit 1")],
    ["pre-push", (old: string) => old.replace(LF, `${LF}exit 1${LF}`)],
  ] as const)("a %s that refuses the planted fault and does not say why", async (name, change) => {
    expect(await codeOf(inputOf({ hooks: hooksWith(name, change) }))).toBe("canary-missed");
  }, LIMIT_MS);

  test("a pre-commit that finds the last listed term only", async () => {
    const hooks = hooksWith("pre-commit", (old) => old.replace(`${LF}personal_terms_state=$?${LF}`, `$&PERSONAL_TERMS=$(printf '%s' "$PERSONAL_TERMS" | tail -n 1)${LF}`));
    expect(readFileSync(join(hooks, "pre-commit"), "utf8")).toContain("tail -n 1");
    expect(await codeOf(inputOf({ hooks }))).toBe("canary-missed");
  }, LIMIT_MS);

  // These hooks work on the throwaway repository and go wrong on the real one.
  const wrongOnClone = (name: string, code: number) => hooksWith(name, (old) => old.replace(LF, `${LF}case "$GIT_DIR" in *clone.git) echo "PRIVATE words"; echo "PRIVATE words" >&2; exit ${code};; esac${LF}`));
  test.each([["pre-commit", 1], ["pre-commit", 3], ["commit-msg", 1], ["commit-msg", 3], ["pre-push", 1]] as const)(
    "a %s that ends with %d and does not say why refuses, and not for the change, and the log names it without its words", async (name, end) => {
      const noted: string[] = [];
      expect(await codeOf(inputOf({ hooks: wrongOnClone(name, end) }), noted)).toBe("check-setup");
      expect(noted).toEqual([expect.stringMatching(new RegExp(`^the hook ${name} ended with exit ${end} and named no hit\\. .*core/claude/hooks/${name} in the pinned clone$`))]);
      expect(noted.join()).not.toContain("PRIVATE");
    }, LIMIT_MS);

  // As publish calls them, so that the words reach the run's log.
  test("a git that fails is named in the log by its word only", async () => {
    const noted: string[] = [], { checks } = openPublishTools({ paths: {} } as SandboxConfig, {} as Borrowed, (what) => noted.push(what));
    await expect(checks({ ...inputOf(), tree: "0".repeat(40) })).rejects.toThrow("check-setup");
    expect(noted).toEqual(["git read-tree ended with exit 128 in the checks"]);
  }, LIMIT_MS);

  const setups: [string, () => Case][] = [
    ["an empty identity file", () => ({ identityHome: homeWith("") })],
    ["an identity file that names nobody", () => ({ identityHome: homeWith(JSON.stringify({ names: [], emails: [EMAIL] })) })],
    ["an identity file without an email", () => ({ identityHome: homeWith(JSON.stringify({ names: [NAME], emails: [] })) })],
    ["an identity file whose emails stand under another word", () => ({ identityHome: homeWith(JSON.stringify({ names: [NAME], email: [EMAIL] })) })],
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

  test("a changed file that is too long to be read whole", async () => {
    const input = inputOf(), long = `${"x".repeat(99)}${LF}`.repeat(170_000);
    const base = commitOf(input.gitDir, treeOf(input.gitDir, BASE, { "docs/a.md": long }), BASE);
    expect(await codeOf({ ...input, base, parent: base, tree: treeOf(input.gitDir, base, { "docs/a.md": `${long}two${LF}` }) })).toBe("check-setup");
  }, LIMIT_MS);

  // pre-commit gives the reason "identity" for each of these.
  const unfit: [string, string][] = [
    ["a listed name", `${NAME} archive`], ["a listed email", `mail of ${EMAIL}`], ["the login name", "quagmire-login shed"],
    ["the machine name", "quagmire-box shed"],
  ];
  const machine = { USERNAME: "quagmire-login", COMPUTERNAME: "quagmire-box" };
  test.each(unfit)("a first term with %s does not stop the canaries", async (_, first) => {
    expect(await withEnv(machine, () => codeOf(inputOf({ termsFile: termsWith({ terms: [first, TERM] }) })))).toBe("ok");
  }, LIMIT_MS);

  test("a term list without one term the hook can be proved with", async () => {
    expect(await withEnv(machine, () => codeOf(inputOf({ termsFile: termsWith({ terms: unfit.map(([, term]) => term) }) })))).toBe("canary-missed");
  }, LIMIT_MS);

  // The hooks search for a term letter by letter as their list has it.
  test.each([
    ["blanks around it", [`  ${SECOND_TERM}  `, TERM]], ["a tab behind it", [`${SECOND_TERM}${TAB}`, TERM]],
    ["two blanks in it", [SECOND_TERM.replace(" ", "  "), TERM]], ["a blank behind it, after a good one", [TERM, `${SECOND_TERM} `]], ["a hidden character behind it", [TERM, `${SECOND_TERM}${ZWSP} `]],
  ])("a term listed with %s is found without", async (_, terms) => {
    expect(await codeOf(inputOf({ termsFile: termsWith({ terms }), files: { "docs/a.md": `the ${SECOND_TERM}, twice${LF}` } }))).toBe("term");
  }, LIMIT_MS);

  test("a list whose only term has blanks around it does not stop a clean change", async () => {
    const input = inputOf({ termsFile: termsWith({ terms: [`  ${SECOND_TERM}  `] }) });
    expect(await codeOf(input)).toBe("ok");
    // The push starts pre-push once more, with the list that this key names.
    const list = git(input.gitDir, ["config", "--local", "--get", "harness.personalTermsFile"]);
    expect(JSON.parse(readFileSync(list, "utf8"))).toEqual({ terms: [SECOND_TERM] });
  }, LIMIT_MS);

  test("a clone that cannot take the list of terms", async () => {
    const input = inputOf();
    mkdirSync(join(input.gitDir, "sandbox-terms.json"));
    expect(await codeOf(input)).toBe("check-setup");
  }, LIMIT_MS);

  test("no git, and elsewhere than on Windows no shell beside it", async () => {
    const bin = folder(), input = inputOf(), code = () => withEnv({ PATH: bin }, () => codeOf(input));
    expect(await code()).toBe("check-setup");
    if (process.platform === "win32") return;
    symlinkSync(Bun.which("git")!, join(bin, "git"));
    expect(await code()).toBe("check-setup");
    symlinkSync(Bun.which("sh")!, join(bin, "sh"));
    expect(await code()).toBe("ok");
  }, LIMIT_MS);

  // The real git, except for the question where it keeps its programs.
  test.skipIf(process.platform !== "win32").each([["fails to say where its shell is", 1, true], ["names a place without a shell", 0, false]])("a git that %s", async (_, end, isRight) => {
    const bin = folder(), input = inputOf(), real = Bun.which("git")!, place = isRight ? git(input.gitDir, ["--exec-path"]) : folder();
    const program = (code: number) => writeFileSync(join(bin, "git.cmd"), [`@if not "%~1"=="--exec-path" goto real`, `@echo ${place}`, `@exit /b ${code}`, ":real", `@"${real}" %*`].join(CR + LF));
    const code = () => withEnv({ PATH: `${bin}${delimiter}${join(process.env.SystemRoot!, "System32")}` }, () => codeOf(input));
    program(end); expect(await code()).toBe("check-setup");
    if (isRight) { program(0); expect(await code()).toBe("ok"); }
  }, LIMIT_MS);

  // Only there is git asked where it keeps its shell.
  test.skipIf(process.platform !== "win32")("a git that does not say where its shell is", async () => {
    const bin = folder(), input = inputOf();
    writeFileSync(join(bin, "git.cmd"), `@"%SystemRoot%\\System32\\ping.exe" -n 60 127.0.0.1 >nul${CR}${LF}`);
    const start = performance.now();
    // System32 holds taskkill, which ends the ping as well.
    expect(await withEnv({ PATH: `${bin}${delimiter}${join(process.env.SystemRoot!, "System32")}` }, () => codeOf(input))).toBe("check-setup");
    expect(performance.now() - start).toBeLessThan(40_000);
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
    const bin = folder(), marker = join(folder(), "marker"), home = homeWith(JSON.stringify({ names: [NAME], emails: [EMAIL] }));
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
