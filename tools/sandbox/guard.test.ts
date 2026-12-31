import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SandboxRefusal } from "./errors";
import { checkOutsideCheckout, childEnv, containsTerm, cwdHasAutoloadFile, holdsToken, loadTerms, remoteMatches, requireCurrentCheckout, requireQuietFetch, toolState } from "./guard";

const ROOT = mkdtempSync(join(tmpdir(), "sandbox-guard-"));
afterAll(() => rmSync(ROOT, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
const folder = (name: string) => mkdtempSync(join(ROOT, `${name}-`));
const env = childEnv(process.env);

describe("childEnv", () => {
  test("a token nobody listed does not reach a child", () => expect(childEnv({ PATH: "p", GH_TOKEN: "t", NEW_SECRET: "s" })).toEqual({ PATH: "p" }));

  test.each(["OP_SERVICE_ACCOUNT_TOKEN", "ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN", "BUN_CONFIG_VERBOSE_FETCH", "GIT_DIR", "SSH_AUTH_SOCK", "PATH_TOKEN", "MY_HOME"])(
    "%s is dropped", (name) => expect(childEnv({ [name]: "x", PATH: "p" })).toEqual({ PATH: "p" }));

  test("names match in any letter case and keep the parent's spelling", () => {
    const parent = { Path: "p", SystemRoot: "r" };
    expect(childEnv(parent)).toEqual(parent);
  });

  test("of two spellings of one name the listed one is passed", () =>
    expect(childEnv({ home: "other", HOME: "real" })).toEqual({ HOME: "real" }));

  test("extra adds what the caller names", () => expect(childEnv({ PATH: "p", GH_TOKEN: "t" }, { GH_TOKEN: "mine" })).toEqual({ PATH: "p", GH_TOKEN: "mine" }));

  // Windows spells it Path and reads both as one variable, so passing both would leave the child's value to chance.
  test("extra replaces the parent's value under another spelling", () => expect(childEnv({ Path: "p" }, { PATH: "only" })).toEqual({ PATH: "only" }));

  test("a real child sees none of the parent's tokens", () => {
    const parent = { ...process.env, GH_TOKEN: "planted" };
    const child = Bun.spawnSync([process.execPath, "-e", "console.log(process.env.GH_TOKEN ?? 'absent')"], { env: childEnv(parent), cwd: ROOT });
    expect(child.stdout.toString().trim()).toBe("absent");
  });
});

describe("requireQuietFetch", () => {
  test.each([["BUN_CONFIG_VERBOSE_FETCH", "curl"], ["BUN_CONFIG_VERBOSE_FETCH", ""], ["bun_config_verbose_fetch", "1"]])("%s=%p refuses", (name, value) =>
    expect(() => requireQuietFetch({ PATH: "p", [name]: value })).toThrow(SandboxRefusal));
  test("a quiet environment passes", () => expect(() => requireQuietFetch({ PATH: "p", BUN_CONFIG_VERBOSE_FETCH: undefined })).not.toThrow());
});

describe("cwdHasAutoloadFile", () => {
  test("an empty folder has none", () => expect(cwdHasAutoloadFile(folder("cwd"))).toBe(false));
  test.each(["bunfig.toml", ".env", ".env.local", "BUNFIG.TOML", ".Env.production"])("%s is found", (name) => {
    const dir = folder("cwd");
    writeFileSync(join(dir, name), "");
    expect(cwdHasAutoloadFile(dir)).toBe(true);
  });
  test("a folder that cannot be listed counts as unsafe", () => expect(cwdHasAutoloadFile(join(ROOT, "absent"))).toBe(true));
});

describe("remoteMatches", () => {
  const REPO = "owner/example";
  test.each([`https://github.com/${REPO}.git`, `https://github.com/${REPO}`, `git@github.com:${REPO}`, `ssh://git@github.com/${REPO}.git`, "https://github.com/OWNER/Example"])(
    "%s is the repository", (url) => expect(remoteMatches(url, REPO)).toBe(true));
  test.each([`https://github.com/${REPO}-fork.git`, `https://notgithub.com/${REPO}.git`, `https://example.test/github.com/${REPO}`, `https://github.com.example.test/${REPO}.git`,
    `git@notgithub.com:${REPO}`, `http://github.com/${REPO}`, "https://github.com/owner/..", ""])("%p is not", (url) => expect(remoteMatches(url, REPO)).toBe(false));
});

describe("checkOutsideCheckout", () => {
  const reason = (r: ReturnType<typeof checkOutsideCheckout>) => (r.ok ? "" : r.reason);
  const file = (dir: string) => {
    writeFileSync(join(dir, "f.json"), "{}");
    return join(dir, "f.json");
  };

  test("a file and a folder outside every checkout pass", () => {
    const dir = folder("plain");
    expect(checkOutsideCheckout(dir, "dir").ok).toBe(true);
    expect(checkOutsideCheckout(file(dir), "file").ok).toBe(true);
  });
  test("a checkout's own root and everything below it refuse, also when .git is a file as in a worktree", () => {
    for (const make of [(p: string) => mkdirSync(p), (p: string) => writeFileSync(p, "gitdir: elsewhere")]) {
      const dir = folder("checkout");
      make(join(dir, ".git"));
      mkdirSync(join(dir, "inner"));
      expect(reason(checkOutsideCheckout(dir, "dir"))).toContain("checkout");
      expect(reason(checkOutsideCheckout(file(join(dir, "inner")), "file"))).toContain("checkout");
    }
  });
  test("a relative path, a missing one and the wrong kind refuse", () => {
    const dir = folder("kind");
    for (const [path, kind] of [["f.json", "file"], [join(dir, "absent"), "file"], [dir, "file"], [file(dir), "dir"]] as const) expect(checkOutsideCheckout(path, kind).ok).toBe(false);
  });
  // A junction on Windows, which needs no privilege. lstat reports either as a link.
  test("a link refuses", () => {
    const dir = folder("link");
    mkdirSync(join(dir, "target"));
    symlinkSync(join(dir, "target"), join(dir, "link"), process.platform === "win32" ? "junction" : "dir");
    expect(reason(checkOutsideCheckout(join(dir, "link"), "dir"))).toContain("symbolic link");
  });
  test("a folder above that cannot be searched refuses", () => {
    const path = file(folder("denied"));
    const result = checkOutsideCheckout(path, "file", {
      lstatSync: (asked) => {
        if (asked !== path) throw Object.assign(new Error("denied"), { code: "EACCES" });
        return { isSymbolicLink: () => false, isFile: () => true, isDirectory: () => false };
      },
    });
    expect(reason(result)).toContain("cannot be checked");
  });
});

// Each built from parts. The patterns are those of pre-commit.
describe("tokens", () => {
  const many = (n: number) => "0aZ9".repeat(n), upper = "A1B2".repeat(4), dashes = "-".repeat(5);
  const tokens: [string, string][] = [
    ["GitHub", ["gh", "s_", many(9)].join("")], ["GitHub, fine-grained", ["github", "_pat_", many(15)].join("")], ["AWS", ["AK", "IA", upper].join("")],
    ["Slack", ["xo", "xb-", many(3)].join("")], ["Anthropic", ["sk-", "ant-", many(5)].join("")], ["OpenAI", ["sk-", "proj-", many(5)].join("")],
    ["Google", ["AI", "za", many(9)].join("").slice(0, 39)], ["Stripe", ["sk_", "live_", many(6)].join("")], ["npm", ["np", "m_", many(9)].join("")],
    ["1Password", ["ops", "_eyJ", many(5)].join("")], ["a private key", [dashes, "BEGIN OPENSSH ", "PRIVATE KEY", dashes, String.fromCharCode(13, 10), "x"].join("")],
    ["a private key on one line", [dashes, "BEGIN ", "PRIVATE KEY", dashes, String.fromCharCode(92), "n", many(5)].join("")],
    ["GitHub, split by a hidden character", ["gh", "p_", String.fromCharCode(0x200b), many(9)].join("")],
  ];
  test.each(tokens)("%s", (_, token) => {
    expect(holdsToken(`x ${token}`)).toBe(true);
    expect(holdsToken(`x ${token.slice(0, 9)}`)).toBe(false);
  });
  test("a sentence about a key header is no key", () => {
    expect(holdsToken(`A file with ${dashes}BEGIN PRIVATE KEY${dashes} in it.`)).toBe(false);
  });
});

describe("terms", () => {
  const ZERO_WIDTH = String.fromCharCode(0x200b), SOFT_HYPHEN = String.fromCharCode(0xad);
  const terms = (content: string | Uint8Array) => {
    const path = join(folder("terms"), "terms.json");
    writeFileSync(path, content);
    return loadTerms(path);
  };

  test("a term is found in any letter case and taken literally", () => {
    expect(containsTerm("An EXAMPLE PERSON wrote it", "example person")).toBe(true);
    expect(containsTerm("a.b", "a*b")).toBe(false);
  });
  // The reviewer's own list of hidden characters leaves out the soft hyphen, so this pins that stripHidden is used.
  test("a term split by a hidden character is still found", () => {
    for (const c of [ZERO_WIDTH, SOFT_HYPHEN]) expect(containsTerm(`An exam${c}ple person`, "example person")).toBe(true);
  });
  test("the list is read and other keys are ignored", () =>
    expect(terms(JSON.stringify({ terms: [" placeholder-project ", "Example Person"], other: 1 }))).toEqual({ ok: true, terms: ["placeholder-project", "Example Person"] }));
  test.each([
    ["an empty list", '{"terms":[]}'], ["no list", '{"names":["x"]}'], ["a blank term", '{"terms":["x"," "]}'], ["a number", '{"terms":["x",3]}'],
    ["a term of hidden characters only", JSON.stringify({ terms: [ZERO_WIDTH + SOFT_HYPHEN] })], ["broken JSON", "{ terms: "], ["an empty file", ""],
    ["an array", '["x"]'], ["the list twice", '{"terms":["x"],"terms":["y"]}'],
    ["nesting too deep to walk", `{"terms":["x"],"y":${"[".repeat(32_000)}${"]".repeat(32_000)}}`],
    ["a file over the size limit", JSON.stringify({ terms: ["x".repeat(70_000)] })],
  ])("%s refuses", (_name, content) => expect(terms(content).ok).toBe(false));
  // Read leniently, the letter becomes a replacement character and the term then matches nothing.
  test("a list with a letter outside ASCII loads as UTF-8 and refuses in a legacy Windows encoding", () => {
    const term = `Ren${String.fromCharCode(0xe9)} Example`, list = JSON.stringify({ terms: [term] });
    expect(terms(list)).toEqual({ ok: true, terms: [term] });
    expect(terms(Buffer.from(list, "latin1")).ok).toBe(false);
  });
  test("a list inside a checkout refuses, and the reason names neither path nor term", () => {
    const dir = folder("terms");
    mkdirSync(join(dir, ".git"));
    writeFileSync(join(dir, "terms.json"), '{"terms":["placeholder-project"]}');
    const result = loadTerms(join(dir, "terms.json"));
    expect(result.ok ? "" : result.reason).toContain("checkout");
    expect(JSON.stringify(result)).not.toContain("placeholder-project");
    expect(result.ok ? "" : result.reason).not.toContain("sandbox-guard");
  });
});

function git(dir: string, ...args: string[]): string {
  const p = Bun.spawnSync(["git", "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "core.hooksPath=", "-C", dir, ...args], { env, stdout: "pipe", stderr: "pipe" });
  if (p.exitCode !== 0) throw new Error(`git ${args[0]}: ${p.stderr.toString()}`);
  return p.stdout.toString().trim();
}
function commit(dir: string, name: string, content: string): string {
  writeFileSync(join(dir, name), content);
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", name);
  return git(dir, "rev-parse", "HEAD");
}
function repository(): string {
  const dir = folder("repo");
  git(dir, "init", "-q", "-b", "master");
  commit(dir, ".gitignore", "*.log\n");
  commit(dir, "frames.ts", "export {};\n");
  return dir;
}

describe("toolState", () => {
  test("a clean checkout reads clean, with its commit", () => {
    const dir = repository();
    writeFileSync(join(dir, "run.log"), "ignored by the committed list");
    const noted: string[] = [];
    expect(toolState(dir, env, (what) => noted.push(what))).toEqual({ revision: git(dir, "rev-parse", "HEAD"), dirty: false });
    expect(noted).toEqual([]);
  });
  // Bun loads an untracked frames.tsx in place of frames.ts.
  test.each<[string, string[], (dir: string) => void]>([
    ["an edit", ["status found something"], (d) => writeFileSync(join(d, "frames.ts"), "edited")],
    ["an untracked file that settings hide", ["status found something", "ls-files --others found something"], (d) => { git(d, "config", "status.showUntrackedFiles", "no"); writeFileSync(join(d, "frames.tsx"), ""); }],
    ["a file that only .git/info/exclude ignores", ["ls-files --others found something"], (d) => { mkdirSync(join(d, ".git", "info"), { recursive: true }); writeFileSync(join(d, ".git", "info", "exclude"), "*.tsx\n"); writeFileSync(join(d, "frames.tsx"), ""); }],
    ["a folder that ignores itself", ["ls-files --others found something"], (d) => { mkdirSync(join(d, "sub")); writeFileSync(join(d, "sub", ".gitignore"), "*\n"); }],
    ["an edit git was told to overlook", ["ls-files -v found something"], (d) => { git(d, "update-index", "--assume-unchanged", "frames.ts"); writeFileSync(join(d, "frames.ts"), "edited"); }],
    ["an edit behind a replaced commit", ["status found something"], (d) => { const head = git(d, "rev-parse", "HEAD"), other = commit(d, "frames.ts", "edited"); git(d, "update-ref", "HEAD", head); git(d, "replace", head, other); }],
    ["an index git cannot read, over an edit", ["status ended with exit 128", "ls-files -v ended with exit 128", "ls-files --others ended with exit 128"], (d) => { writeFileSync(join(d, "frames.ts"), "edited"); writeFileSync(join(d, ".git", "index"), "damaged"); }],
    ["an edit under skip-worktree", ["ls-files -v found something"], (d) => { git(d, "update-index", "--skip-worktree", "frames.ts"); writeFileSync(join(d, "frames.ts"), "edited"); }],
  ])("%s makes it dirty and says which look found it", (_name, looks, change) => {
    const dir = repository(), noted: string[] = [];
    change(dir);
    expect(toolState(dir, env, (what) => noted.push(what)).dirty).toBe(true);
    // The whole of it, so no name of a file and nothing that git said.
    expect(noted).toEqual(looks.map((look) => `the look at a checkout: git ${look}`));
  });
  test("a folder that is no checkout throws and says which look failed", () => {
    const noted: string[] = [];
    expect(() => toolState(folder("none"), env, (what) => noted.push(what))).toThrow("tool-stale");
    expect(noted).toEqual(["the look at a checkout: git rev-parse ended with exit 128"]);
  });
  // One that hangs would hold every command for good, and in start and publish the store's lock with it.
  test("every git it starts has a time limit", () => {
    const dir = repository(), spy = spyOn(Bun, "spawnSync");
    toolState(dir, env);
    const limits = (spy.mock.calls as unknown as [string[], { timeout?: number }][]).map(([, options]) => options.timeout);
    spy.mockRestore();
    expect(limits).toEqual([60_000, 60_000, 60_000, 60_000]);
  });
  test("a repository with longer commit names throws", () => {
    const dir = folder("sha256"), noted: string[] = [];
    git(dir, "init", "-q", "--object-format=sha256"); commit(dir, "a.txt", "one");
    expect(git(dir, "rev-parse", "HEAD")).toHaveLength(64);
    expect(() => toolState(dir, env, (what) => noted.push(what))).toThrow("tool-stale");
    expect(noted).toEqual(["the look at a checkout: git rev-parse found something"]);
  });
});

describe("requireCurrentCheckout", () => {
  const REPO = "owner/example";
  // A clone whose origin is named as on GitHub. Its ssh command is a script that serves the local upstream instead,
  // so the real address check runs and nothing leaves this machine.
  function cloned(origin = `git@github.com:${REPO}.git`): { upstream: string; clone: string } {
    const upstream = repository(), clone = folder("clone"), script = join(folder("ssh"), "ssh.sh");
    git(clone, "clone", "-q", upstream, ".");
    writeFileSync(script, `exec git upload-pack '${upstream.replaceAll("\\", "/")}'\n`);
    git(clone, "config", "core.sshCommand", `sh '${script.replaceAll("\\", "/")}'`);
    git(clone, "config", "ssh.variant", "simple"); git(clone, "config", "http.proxy", "http://127.0.0.1:1");
    git(clone, "remote", "set-url", "origin", origin);
    return { upstream, clone };
  }

  test("a clean checkout at the remote's head gives its commit", () => {
    const { upstream, clone } = cloned();
    // Asking for HEAD also lists every branch whose last part is HEAD.
    git(upstream, "branch", "a/HEAD", "HEAD~1");
    expect(requireCurrentCheckout(clone, REPO, env)).toBe(git(upstream, "rev-parse", "HEAD"));
  });
  test.each<[string, (r: { upstream: string; clone: string }) => void]>([
    ["behind the remote", (r) => { commit(r.upstream, "new.ts", "new"); }],
    ["ahead of the remote", (r) => { commit(r.clone, "new.ts", "new"); }],
    ["at a branch named like HEAD", (r) => { git(r.upstream, "branch", "a/HEAD", "HEAD~1"); git(r.clone, "reset", "-q", "--hard", "HEAD~1"); }],
    ["with an edit", (r) => writeFileSync(join(r.clone, "frames.ts"), "edited")],
    ["whose remote does not answer", (r) => rmSync(join(r.upstream, ".git"), { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })],
    ["without an origin", (r) => { git(r.clone, "remote", "remove", "origin"); }],
  ])("one %s is stale", (_name, change) => {
    const both = cloned();
    change(both);
    expect(() => requireCurrentCheckout(both.clone, REPO, env)).toThrow("tool-stale");
  });
  test("one of another repository is stale", () => {
    for (const origin of ["git@github.com:owner/other.git", `git@example.test:${REPO}.git`]) expect(() => requireCurrentCheckout(cloned(origin).clone, REPO, env)).toThrow("tool-stale");
  });
  test("a folder that is no checkout is stale", () => expect(() => requireCurrentCheckout(folder("none"), REPO, env)).toThrow(SandboxRefusal));
});
