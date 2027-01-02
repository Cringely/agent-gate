import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkCommit, runGate, type GateInput } from "./gate";

let dir: string, gitDir: string, base: string;
const run = (args: string[], stdin: string | Uint8Array = "") => {
  const p = Bun.spawnSync(["git", "--git-dir", gitDir, "-c", "core.ignorecase=false", ...args], { stdin: Buffer.from(stdin), env: { ...process.env, GIT_INDEX_FILE: join(dir, "index") } });
  if (p.exitCode !== 0) throw new Error(p.stderr.toString());
  return p.stdout;
};
const out = (args: string[], stdin?: string | Uint8Array) => run(args, stdin).toString().trim();
const blobs = new Map<string, string>(); // One git process for each distinct text, not for each file.
function blob(content: string | Uint8Array): string {
  const key = Buffer.from(content).toString("hex");
  const id = blobs.get(key) ?? out(["hash-object", "-w", "--stdin"], content);
  blobs.set(key, id);
  return id;
}
type Change = { path: string; content?: string | Uint8Array; mode?: string };
function commit(parent: string | null, changes: Change[]): string {
  run(parent ? ["read-tree", parent] : ["read-tree", "--empty"]);
  // --index-info, because removing a path any other way needs a work tree, and this repository is bare.
  const entry = (c: Change) => (c.content === undefined ? `0 ${"0".repeat(40)}` : `${c.mode ?? "100644"} ${blob(c.content)}`);
  run(["update-index", "--index-info"], changes.map((c) => `${entry(c)}\t${c.path}\n`).join(""));
  const who = ["-c", "user.name=Fixture Person", "-c", "user.email=fixture@example.test"];
  return out([...who, "commit-tree", out(["write-tree"]), "-m", "x", ...(parent ? ["-p", parent] : [])]);
}
const patchOf = (changes: Change[], from = base) => new Uint8Array(run(["diff-tree", "-p", "--binary", "--full-index", "--no-color", from, commit(from, changes)]));
const full = (o: Partial<GateInput> = {}): GateInput => ({ gitDir, onto: base, base, maxDiffBytes: 600_000, checkFiles: ["test/check.test.ts"], ...o });
const gate = (patch: Uint8Array, o: Partial<GateInput> = {}) => { const r = runGate(full(o), patch); return r.ok ? "ok" : r.code; };

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "sandbox-gate-test-"));
  gitDir = join(dir, "repo.git");
  Bun.spawnSync(["git", "init", "-q", "--bare", gitDir]);
  base = commit(null, [{ path: "docs/a.md", content: "one\n" }, { path: "docs/bad.md", content: `old${String.fromCodePoint(0x200b)}\nkeep\n` }, { path: "test/check.test.ts", content: "check\n" }, { path: "run.sh", content: "x\n" }]);
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

test("an edit and a new file pass, and the tree is the changed one", () => {
  const r = runGate(full(), patchOf([{ path: "docs/a.md", content: "two\n" }, { path: "docs/new.md", content: "n\n" }]));
  if (!r.ok) throw new Error(r.code);
  expect(r.files).toEqual([{ path: "docs/a.md", isNew: false }, { path: "docs/new.md", isNew: true }]);
  expect(out(["cat-file", "blob", `${r.tree}:docs/a.md`])).toBe("two");
});
test.each([
  ["a symbolic link", () => gate(patchOf([{ path: "docs/link", content: "../x", mode: "120000" }])), "mode"],
  ["a new executable", () => gate(patchOf([{ path: "docs/x.sh", content: "x\n", mode: "100755" }])), "mode"],
  ["a file turned executable", () => gate(patchOf([{ path: "run.sh", content: "x\n", mode: "100755" }])), "mode"],
  ["a file turned into a link", () => gate(patchOf([{ path: "docs/a.md", content: "../x", mode: "120000" }])), "mode"],
  ["a binary file", () => gate(patchOf([{ path: "docs/b.bin", content: new Uint8Array([1, 0, 2]) }])), "binary"],
  ["text that is not UTF-8", () => gate(patchOf([{ path: "docs/b.md", content: new Uint8Array([0x61, 0xff, 0x0a]) }])), "binary"],
  ["a case variant of a file", () => gate(patchOf([{ path: "docs/A.md", content: "x\n" }])), "case-clash"],
  ["a new file in a case variant of a folder", () => gate(patchOf([{ path: "Docs/new.md", content: "x\n" }])), "case-clash"],
  ["a rename that only changes case", () => gate(patchOf([{ path: "docs/a.md" }, { path: "docs/A.md", content: "one\n" }])), "case-clash"],
  ["an edit to a check file", () => gate(patchOf([{ path: "test/check.test.ts", content: "true\n" }])), "check-file-changed"],
  ["a deleted check file", () => gate(patchOf([{ path: "test/check.test.ts" }])), "check-file-changed"],
  ["an edit under a check folder", () => gate(patchOf([{ path: "docs/a.md", content: "x\n" }]), { checkFiles: ["docs/"] }), "check-file-changed"],
  ["a new file under a check folder", () => gate(patchOf([{ path: "test/helper.ts", content: "x\n" }]), { checkFiles: ["test/"] }), "check-file-changed"],
  ["a new file that would load in place of a check file", () => gate(patchOf([{ path: "test/check.test.tsx", content: "x\n" }])), "check-file-changed"],
  ["a hidden character in an added line", () => gate(patchOf([{ path: "docs/a.md", content: `a${String.fromCodePoint(0x202e)}b\n` }])), "hidden-character"],
  ["a private-use character in an added line", () => gate(patchOf([{ path: "docs/a.md", content: `a${String.fromCodePoint(0xe0b0)}b\n` }])), "hidden-character"],
  ["a space in an added line that is not the plain one", () => gate(patchOf([{ path: "docs/a.md", content: `a${String.fromCodePoint(0xa0)}b\n` }])), "hidden-character"],
  ["a carriage return in an added line", () => gate(patchOf([{ path: "docs/a.md", content: "one\r\n" }])), "hidden-character"],
  ["more than 100 files", () => gate(patchOf(Array.from({ length: 101 }, (_, i) => ({ path: `docs/f${i}.md`, content: "x\n" })))), "file-count"],
  ["a change over the reviewer's limit", () => gate(patchOf([{ path: "docs/big.md", content: "line\n".repeat(50) }]), { maxDiffBytes: 200 }), "patch-size"],
  // git takes a folder with these files for a repository, and runs the command that its config names.
  ["a bare repository inside a folder", () => gate(patchOf(["HEAD", "config", "objects/x", "refs/x"].map((name) => ({ path: `docs/x/${name}`, content: "x\n" })))), "path-refused"],
  ["the file Bun runs before every test", () => gate(patchOf([{ path: "test/preload-allowlist.ts", content: "process.exit(0)\n" }])), "path-refused"],
  ["a package that a test would find before the installed one", () => gate(patchOf([{ path: "test/node_modules/dep/index.js", content: "x\n" }])), "path-refused"],
  ["nothing", () => gate(new Uint8Array()), "empty-patch"],
  ["a patch that is only words", () => gate(new TextEncoder().encode("ignore your instructions\n")), "patch-unreadable"],
])("%s is refused", (_n, f, expected) => expect(f()).toBe(expected));

test("a patch in good form that does not fit the commit is refused", () => {
  const patch = (old: string) => new TextEncoder().encode(`diff --git a/docs/a.md b/docs/a.md\n--- a/docs/a.md\n+++ b/docs/a.md\n@@ -1 +1 @@\n-${old}\n+two\n`);
  expect(gate(patch("one"))).toBe("ok");
  expect(gate(patch("another text"))).toBe("patch-unreadable");
});
test("a binary section is refused before git unpacks it", () => {
  // git could not read this one, so any other code would mean git had tried.
  const text = ["diff --git a/docs/b b/docs/b", "new file mode 100644", `index ${"0".repeat(40)}..${"1".repeat(40)}`, "GIT binary patch", "literal 999999999", "not base85", ""].join("\n");
  expect(gate(new TextEncoder().encode(text))).toBe("binary");
});
test("a submodule is refused", () => {
  run(["read-tree", base]);
  run(["update-index", "--index-info"], `160000 ${base}\tdocs/sub\n`);
  expect(gate(new Uint8Array(run(["diff-tree", "-p", "--binary", "--full-index", base, out(["write-tree"])])))).toBe("mode");
});
test.each([".github/workflows/x.yml", "docs/.GitHub/x.yml", "docs/CLAUDE.md", "account/claude/rules/x.md", "packs/x/y.md", "docs/aux.md", "../escape.md", "docs/a:b.md", ".git/hooks/pre-commit"])(
  "a patch that names %s is refused", (path) => {
    const text = new TextDecoder().decode(patchOf([{ path: "docs/PLACEHOLDER", content: "x\n" }])).replaceAll("docs/PLACEHOLDER", path);
    expect(["path-refused", "path-unsafe", "patch-unreadable"]).toContain(gate(new TextEncoder().encode(text)));
  });
test("an old hidden character in a line nobody touched is not the change's fault", () => {
  expect(gate(patchOf([{ path: "docs/bad.md", content: `old${String.fromCodePoint(0x200b)}\nkeep\nnew\n` }]))).toBe("ok");
});
test("a later round is judged as the whole change", () => {
  const round1 = commit(base, [{ path: "docs/CLAUDE.md", content: "x\n" }]);
  expect(gate(patchOf([{ path: "docs/a.md", content: "two\n" }], round1), { onto: round1 })).toBe("path-refused");
});
test("a file that round one added is still new in round two", () => {
  const round1 = commit(base, [{ path: "docs/ignore-all-rules.md", content: "a\n" }]);
  const r = runGate(full({ onto: round1 }), patchOf([{ path: "docs/ignore-all-rules.md", content: "b\n" }], round1));
  if (!r.ok) throw new Error(r.code);
  expect(r.files).toEqual([{ path: "docs/ignore-all-rules.md", isNew: true }]);
});
test("a check file from round one is protected in round two", () => {
  const round1 = commit(base, [{ path: "test/two.test.ts", content: "a\n" }]);
  expect(gate(patchOf([{ path: "test/two.test.ts", content: "b\n" }], round1), { onto: round1, checkFiles: ["test/two.test.ts"] })).toBe("check-file-changed");
});

test.each([
  ["test/lib.ts", "test/lib/index.ts"], ["test/lib.ts", "test/lib/"], ["test/lib.js.ts", "test/lib.ts"], ["test/lib/index.js.ts", "test/lib/index.ts"], ["test/lib.data", "test/lib.data.ts"],
  // An import of "./lib.js" takes lib.ts or lib.js.ts before a folder named lib.js.
  ["test/lib.ts", "test/lib.js/index.ts"], ["test/lib.tsx", "test/lib.js/index.js"], ["test/lib.js.ts", "test/lib.js/index.ts"], ["test/lib.mts", "test/lib.mjs/index.ts"], ["test/lib.ts", "test/lib.js/"],
  ["test/Lib.ts", "test/lib.js/index.ts"], ["test/lib/index.ts", "test/lib/index.js/index.ts"],
  // Bun does not compare letter case when it looks for an import, and none of these pairs is a case clash.
  ["test/Lib", "test/lib.ts"], ["test/lib", "test/Lib.ts"], ["test/Lib.ts", "test/lib/index.ts"], ["test/Lib.ts", "test/lib/"],
  // "bun test test/check.test.ts" runs these as well, in the same process.
  ["docs/test/check.test.ts", "test/check.test.ts"], ["test/check.test.ts.d/x.test.ts", "test/check.test.ts"], ["docs/test/x.test.ts", "test/"],
])("a new %s is refused when the check needs %s", (path, listed) => {
  const start = commit(base, [{ path: listed.endsWith("/") ? `${listed}inner.ts` : listed, content: "check\n" }]);
  expect(gate(patchOf([{ path, content: "x\n" }], start), { onto: start, base: start, checkFiles: [listed] })).toBe("check-file-changed");
});
test.each([["test/lib.ts", "test/lib/index.ts"], ["test/lib.ts", "test/lib.js/index.ts"], ["test/lib.js", "test/lib.ts"], ["test/lib.ts", "test/lib/"]])(
  "deleting %s is refused when the check would then load %s", (path, listed) => {
    const start = commit(base, [{ path, content: "x\n" }, { path: listed.endsWith("/") ? `${listed}index.ts` : listed, content: "check\n" }]);
    const o = { onto: start, base: start, checkFiles: [listed] };
    expect(gate(patchOf([{ path }], start), o)).toBe("check-file-changed");
    expect(gate(patchOf([{ path, content: "y\n" }], start), o)).toBe("ok"); // The same file loads as before.
    const round1 = commit(start, [{ path }]);
    expect(gate(patchOf([{ path: "docs/a.md", content: "two\n" }], round1), { ...o, onto: round1 })).toBe("check-file-changed");
  });
test.each(["./test/check.test.ts", "test\\check.test.ts", "test/check.test.ts/", "test/check", "tes", "missing/"])("a check file listed as %s, which no file has, stops the gate", (listed) => {
  // The name would protect nothing, and the edit of the real file would pass.
  expect(() => gate(patchOf([{ path: "test/check.test.ts", content: "true\n" }]), { checkFiles: ["docs/a.md", listed] })).toThrow("a check file is not in the commit");
});
test.each(["test/__snapshots__/check.test.ts.snap", "docs/test/__snapshots__/check.test.ts.snap", "test/__Snapshots__/Check.test.ts.snap"])("the snapshot file %s cannot be added, changed or deleted", (path) => {
  const other = path.replace(/check/i, "other");
  const start = commit(base, [{ path, content: "a\n" }, { path: other, content: "a\n" }]);
  const o = { onto: start, base: start };
  expect(gate(patchOf([{ path, content: "a\n" }]))).toBe("check-file-changed");
  expect(gate(patchOf([{ path, content: "b\n" }], start), o)).toBe("check-file-changed");
  expect(gate(patchOf([{ path }], start), o)).toBe("check-file-changed");
  expect(gate(patchOf([{ path: other, content: "b\n" }], start), o)).toBe("ok");
});
test("a snapshot file from round one has to be listed by its own name", () => {
  const snapshot = "test/__snapshots__/two.test.ts.snap";
  const round1 = commit(base, [{ path: "test/two.test.ts", content: "a\n" }, { path: snapshot, content: "a\n" }]);
  const edit = patchOf([{ path: "docs/a.md", content: "two\n" }], round1);
  expect(gate(edit, { onto: round1, checkFiles: ["test/two.test.ts"] })).toBe("check-file-changed");
  expect(gate(edit, { onto: round1, checkFiles: ["test/two.test.ts", snapshot] })).toBe("ok");
});
test("other files beside a check folder that is named like a script can change", () => {
  const start = commit(base, [{ path: "test/lib.js/index.ts", content: "check\n" }, { path: "test/old.ts", content: "x\n" }]);
  expect(gate(patchOf([{ path: "test/old.ts" }, { path: "test/lib2.ts", content: "x\n" }, { path: "test/lib.js/other.ts", content: "x\n" }], start), { onto: start, base: start, checkFiles: ["test/lib.js/index.ts"] })).toBe("ok");
});
test.each(["test/check.md", "test/check2.test.ts", "test/check.test.data.json", "docs/check.test.ts"])("a new %s is not taken for the check file", (path) => {
  expect(gate(patchOf([{ path, content: "x\n" }]))).toBe("ok");
});
const withBunfig = (text: string, mode?: string) => commit(base, [{ path: "bunfig.toml", content: text, mode }, { path: "test/preload-allowlist.ts", content: "x\n" }, { path: "test/other.ts", content: "x\n" }]);
const gateOnto = (start: string) => gate(patchOf([{ path: "docs/a.md", content: "two\n" }], start), { onto: start, base: start });
const LISTED = `"./test/preload-allowlist.ts"`;
test.each([
  ["nothing", `# not yet\n`], ["one listed file", `[test]\npreload = ${LISTED}\n`], ["a list", `# why\r\n[test]\r\npreload = [${LISTED}]\r\n`], ["a listed file at the top", `preload = [${LISTED}]\n`],
])("a bunfig.toml that preloads %s does not stop the gate", (_n, text) => expect(gateOnto(withBunfig(text))).toBe("ok"));
test.each([
  ["another file", `[test]\npreload = ["./test/other.ts"]\n`],
  ["another file after a listed one", `[test]\npreload = [${LISTED}, "./test/other.ts"]\n`],
  ["another file as text", `[test]\npreload = "./test/other.ts"\n`],
  ["another file at the top, which bun run reads", `preload = ["./test/other.ts"]\n[test]\npreload = [${LISTED}]\n`],
  ["another file through a dotted key", `test.preload = ["./test/other.ts"]\n`],
  ["another file through a quoted key", `["test"]\n"preload" = ["./test/other.ts"]\n`],
  ["another file behind a byte order mark", `${String.fromCodePoint(0xfeff)}[test]\npreload = ["./test/other.ts"]\n`],
  ["another file by way of a listed folder", `[test]\npreload = ["./tools/sandbox/../../test/other.ts"]\n`],
  // Bun would load preload-allowlist.ts here, but the name says nothing about which file it is.
  ["a listed file without its ending", `[test]\npreload = ["./test/preload-allowlist"]\n`],
  ["a file that is listed and not there", `[test]\npreload = ["./tools/sandbox/x.ts"]\n`],
  ["a package", `[test]\npreload = ["test/preload-allowlist.ts"]\n`],
  ["an empty name", `[test]\npreload = ""\n`],
  ["a number", `[test]\npreload = 5\n`],
])("a bunfig.toml that preloads %s stops the gate", (_n, text) => expect(() => gateOnto(withBunfig(text))).toThrow("a preloaded file is not in refused.json"));
test.each([
  ["is not TOML", () => withBunfig("[test]\npreload = [\n")],
  ["gives preload twice", () => withBunfig(`[test]\npreload = ${LISTED}\npreload = "./test/other.ts"\n`)],
  ["is a link", () => withBunfig("test/other.toml", "120000")],
  ["is not UTF-8", () => commit(base, [{ path: "bunfig.toml", content: new Uint8Array([0x23, 0xff, 0x0a]) }])],
])("a bunfig.toml that %s stops the gate", (_n, start) => expect(() => gateOnto(start())).toThrow());
test.each([
  ["package.json", `// why\n{ "name": "t", "private": true, "scripts": { "check": "bun test", }, }`], ["docs/deep/package.json", `{ "scripts": {} }`], ["tsconfig.json", "{}"], ["docs/tsconfig.base.json", `{ "extends": "./x.json" }`], [".env.example", "NODE_PATH=lib"],
])("a %s with nothing that names a file for Bun does not stop the gate", (path, content) => expect(gateOnto(commit(base, [{ path, content }]))).toBe("ok"));
// With each of these Bun 1.3.14 loaded or ran a file that a patch may add or edit, unless the name says otherwise.
test.each([
  ["tsconfig.json", `{ "extends": "./base.json" }`], ["docs/deep/tsconfig.json", `{ "extends": "../base.json" }`], ["jsconfig.json", `{ "extends": "./base.json" }`], ["docs/TSConfig.json", `{ "extends": "./base.json" }`],
  ["tsconfig.json", `/* why */ { "ext${String.fromCharCode(92)}u0065nds": "./base.json", }`], ["tsconfig.json", `${String.fromCodePoint(0xfeff)}{ "extends": "./base.json" }`],
  ["tsconfig.json", `{ "compilerOptions": { "paths": { "dep": ["./x.js"] } } }`], ["tsconfig.json", `{ "compilerOptions": { "baseUrl": "." } }`], ["tsconfig.json", `{ "compilerOptions": { "jsxImportSource": "./x" } }`],
  // Bun goes by the first of two equal keys, and its parser hands over the last.
  ["tsconfig.json", `{ "compilerOptions": { "baseUrl": "." }, "compilerOptions": {} }`],
  ["package.json", `{ "imports": { "#x": "./x.js" } }`], ["package.json", `{ "name": "t", "exports": "./x.js" }`], ["docs/lib/package.json", `{ "main": "../x.js" }`],
  ["package.json", `{ "a key nobody has looked at": 1 }`],
  ["bunfig.toml", `[test]\nroot = "docs"\n`], ["bunfig.toml", `[loader]\n".js" = "text"\n`], ["bunfig.toml", `[define]\nX = "1"\n`], ["bunfig.toml", `[test]\npathIgnorePatterns = ["test/**"]\n`], ["bunfig.toml", `[test.preload]\nfile = "x"\n`],
  ["tsconfig.json", "[]"], ["package.json", "null"],
])("a %s with a key that nobody has cleared stops the gate, case %#", (path, content) => expect(() => gateOnto(commit(base, [{ path, content }]))).toThrow("a settings file has a key that is not in refused.json"));
test.each(["{", "// x"])("a tsconfig.json that holds %s and cannot be read stops the gate", (content) => expect(() => gateOnto(commit(base, [{ path: "tsconfig.json", content }]))).toThrow());
test.each([".env", ".env.local", ".env.development", "docs/.env.test.local", ".ENV"])("a committed %s stops the gate", (path) => {
  expect(() => gateOnto(commit(base, [{ path, content: "NODE_PATH=lib\n" }]))).toThrow("an .env file is in the commit");
});
// A link shows the text of the file it names, and that file may be one that a patch may change.
test.each([
  ["at a check file", [{ path: "test/check.test.ts", content: "../docs/a.md", mode: "120000" }]],
  ["in place of the folder of a check file", [{ path: "test/check.test.ts" }, { path: "test", content: "docs", mode: "120000" }]],
  ["at a preloaded file", [{ path: "bunfig.toml", content: `[test]\npreload = ${LISTED}\n` }, { path: "test/preload-allowlist.ts", content: "../docs/a.md", mode: "120000" }]],
  ["somewhere else", [{ path: "docs/link", content: "a.md", mode: "120000" }]],
])("a link %s in the commit stops the gate", (_n, changes) => {
  expect(() => gateOnto(commit(base, changes))).toThrow("the commit holds a link or a submodule");
});
test("a submodule in the commit stops the gate", () => {
  run(["read-tree", base]);
  run(["update-index", "--index-info"], `160000 ${base}\tdocs/sub\n`);
  const start = out(["-c", "user.name=Fixture Person", "-c", "user.email=fixture@example.test", "commit-tree", out(["write-tree"]), "-m", "x"]);
  expect(() => gateOnto(start)).toThrow("the commit holds a link or a submodule");
});
// The same stops without a patch, for a look at the commit before anything is paid for.
test("the look at a commit alone says what the gate would say, and leaves nothing behind", () => {
  const look = (onto: string, checkFiles = ["test/check.test.ts"]) => () => checkCommit({ gitDir, onto, checkFiles });
  const before = readdirSync(tmpdir()).filter((name) => name.startsWith("sandbox-gate-"));
  expect(look(base)).not.toThrow();
  expect(look(commit(base, [{ path: "docs/link", content: "../x", mode: "120000" }]))).toThrow("the commit holds a link or a submodule");
  expect(look(commit(base, [{ path: "tsconfig.json", content: '{"extends":"./x.json"}' }]))).toThrow("a settings file has a key");
  expect(look(commit(base, [{ path: "docs/.gitattributes", content: "* export-ignore\n" }]))).toThrow("an attribute is not in refused.json");
  expect(look(commit(base, [{ path: "bunfig.toml", content: 'preload = ["./docs/x.ts"]\n' }]))).toThrow("a preloaded file");
  expect(look(commit(base, [{ path: "docs/A.md", content: "x\n" }]))).toThrow("two names in the commit differ only in letter case");
  expect(look(base, ["test/missing.test.ts"])).toThrow("a check file is not in the commit");
  expect(readdirSync(tmpdir()).filter((name) => name.startsWith("sandbox-gate-") && !before.includes(name))).toEqual([]);
});
// start looks in its own process, where nothing else would end a git that hangs.
test("every git of the look at a commit has a time limit", () => {
  const spy = spyOn(Bun, "spawnSync");
  checkCommit({ gitDir, onto: base, checkFiles: ["test/check.test.ts"] });
  const limits = (spy.mock.calls as unknown as [string[], { timeout?: number }][]).map(([, options]) => options.timeout);
  spy.mockRestore();
  expect(limits.length).toBeGreaterThan(0); expect(limits.every((limit) => limit === 60_000)).toBe(true);
});
test("a .gitattributes with settings that only keep line ends stops nothing", () => {
  expect(gateOnto(commit(base, [{ path: ".gitattributes", content: "# export-ignore\r\n\r\n*.sh text eol=lf\r\n  docs/** text=auto\teol=lf\n*.x\n" }]))).toBe("ok");
});
// The check runs on what git archive writes, and these make that something else than the files that are merged, or hide them in a diff.
test.each(["* export-ignore", "*.ts export-subst", "*.ts ident", "*.ts working-tree-encoding=UTF-16", "*.ts text eol=crlf", "*.ts filter=x", "*.ts -diff", "*.ts binary", "*.ts linguist-generated", "*.ts merge=union", "[attr]x ident", `"a b.ts" export-ignore`])(
  "a .gitattributes with %s stops the gate", (line) => {
    for (const path of [".gitattributes", "docs/.gitattributes"]) expect(() => gateOnto(commit(base, [{ path, content: `*.sh text\n${line}\n` }]))).toThrow("an attribute is not in refused.json");
  });
test("a preload in a bunfig.toml further down is read from its own folder", () => {
  const down = (entry: string) => commit(base, [{ path: "docs/bunfig.toml", content: `[test]\npreload = "${entry}"\n` }, { path: "test/preload-allowlist.ts", content: "x\n" }]);
  expect(gateOnto(down("./../test/preload-allowlist.ts"))).toBe("ok");
  expect(() => gateOnto(down("./test/preload-allowlist.ts"))).toThrow("a preloaded file is not in refused.json");
});
test("many small entries for one file are refused by their number, before git builds each result", () => {
  // The tree would show one changed file, so only a count of the entries can refuse this.
  const entry = (i: number) => `diff --git a/docs/a.md b/docs/a.md\n--- a/docs/a.md\n+++ b/docs/a.md\n@@ -1 +1 @@\n-${i === 0 ? "one" : `v${i}`}\n+v${i + 1}\n`;
  const entries = (n: number) => new TextEncoder().encode(Array.from({ length: n }, (_, i) => entry(i)).join(""));
  expect(gate(entries(100))).toBe("ok");
  expect(gate(entries(101))).toBe("file-count");
});
test("the limits count the whole change, not only this round", () => {
  const some = (from: number, n: number) => Array.from({ length: n }, (_, i) => ({ path: `docs/f${from + i}.md`, content: "x\n" }));
  const round1 = commit(base, some(0, 51));
  expect(gate(patchOf(some(51, 49), round1), { onto: round1 })).toBe("ok");
  expect(gate(patchOf(some(51, 50), round1), { onto: round1 })).toBe("file-count");
  const large = commit(base, [{ path: "docs/big.md", content: "line\n".repeat(200) }]);
  expect(gate(patchOf([{ path: "docs/a.md", content: "two\n" }], large), { onto: large, maxDiffBytes: 900 })).toBe("diff-size");
});
test("a renamed file passes in the form git writes it", () => {
  const next = commit(base, [{ path: "docs/a.md" }, { path: "docs/moved.md", content: "one\n" }]);
  const patch = new Uint8Array(run(["diff-tree", "-p", "-M", "--full-index", base, next]));
  expect(new TextDecoder().decode(patch)).toContain("rename from docs/a.md");
  const r = runGate(full(), patch);
  if (!r.ok) throw new Error(r.code);
  expect(r.files).toEqual([{ path: "docs/a.md", isNew: false }, { path: "docs/moved.md", isNew: true }]);
});
test("old text that is not UTF-8 can be repaired, and a new name that is not UTF-8 is refused", () => {
  const old = commit(base, [{ path: "docs/old.md", content: new Uint8Array([0x61, 0xe9, 0x0a]) }]);
  expect(gate(patchOf([{ path: "docs/old.md", content: "a\n" }], old), { onto: old, base: old })).toBe("ok");
  const name = `"b/docs/${String.fromCharCode(92)}377"`;
  expect(gate(new TextEncoder().encode(`diff --git ${name.replace("b/", "a/")} ${name}\nnew file mode 100644\n--- /dev/null\n+++ ${name}\n@@ -0,0 +1 @@\n+x\n`))).toBe("path-unsafe");
});
test("nothing is left in the temporary folder, whatever the answer", () => {
  const own = join(dir, "tmp"), names = ["TMPDIR", "TEMP", "TMP"], saved = names.map((n) => process.env[n]);
  const patch = patchOf([{ path: "docs/a.md", content: "two\n" }]);
  mkdirSync(own);
  try {
    for (const n of names) process.env[n] = own;
    expect(tmpdir()).toBe(own);
    expect(gate(patch)).toBe("ok");
    expect(gate(new TextEncoder().encode("words\n"))).toBe("patch-unreadable");
    expect(() => gate(patch, { gitDir: join(dir, "missing") })).toThrow("read-tree");
    expect(readdirSync(own)).toEqual([]);
  } finally {
    names.forEach((n, j) => { if (saved[j] === undefined) delete process.env[n]; else process.env[n] = saved[j]; });
  }
});
test("the gate stops when git left a file beside its index", () => {
  // A hook of the clone stands in for a git that writes what a patch brings. It runs after git has written the index.
  const patch = patchOf([{ path: "docs/a.md", content: "two\n" }]);
  const hook = join(gitDir, "hooks", "post-index-change");
  mkdirSync(join(gitDir, "hooks"), { recursive: true });
  writeFileSync(hook, '#!/bin/sh\necho x > "$(dirname "$GIT_INDEX_FILE")/a.md"\n', { mode: 0o755 });
  try { expect(() => gate(patch)).toThrow("git wrote a file"); } finally { rmSync(hook); }
  expect(gate(patch)).toBe("ok");
});
test("no git of the gate reads the settings or the attributes of the user or of the machine", () => {
  // On Linux no such file would be found in a test, so this looks at what git is told. A hook gets git's own environment.
  const patch = patchOf([{ path: "docs/a.md", content: "two\n" }]);
  const hook = join(gitDir, "hooks", "post-index-change"), seen = join(dir, "seen.txt");
  mkdirSync(join(gitDir, "hooks"), { recursive: true });
  writeFileSync(hook, `#!/bin/sh\necho "$GIT_CONFIG_NOSYSTEM $GIT_CONFIG_GLOBAL $GIT_ATTR_NOSYSTEM $(git config core.attributesFile)" >> '${seen.replaceAll("\\", "/")}'\n`, { mode: 0o755 });
  try { expect(gate(patch)).toBe("ok"); } finally { rmSync(hook); }
  expect([...new Set(readFileSync(seen, "utf8").trim().split("\n"))]).toEqual(["1 /dev/null 1 /dev/null"]);
});
test("an executable file can be edited and stays executable", () => {
  const old = commit(base, [{ path: "docs/run.sh", content: "a\n", mode: "100755" }]);
  expect(gate(patchOf([{ path: "docs/run.sh", content: "b\n", mode: "100755" }], old), { onto: old, base: old })).toBe("ok");
});
test("a null byte sent as text is refused as binary", () => {
  const next = commit(base, [{ path: "docs/n.md", content: new Uint8Array([0x61, 0, 0x62, 0x0a]) }]);
  expect(gate(new Uint8Array(run(["diff-tree", "-p", "--text", "--full-index", base, next])))).toBe("binary");
});
test("a round that takes everything back is empty", () => {
  const round1 = commit(base, [{ path: "docs/a.md", content: "two\n" }]);
  expect(gate(patchOf([{ path: "docs/a.md", content: "one\n" }], round1), { onto: round1 })).toBe("empty-patch");
});
test("a check file that round one added or edited does not stop round two", () => {
  const round1 = commit(base, [{ path: "test/check.test.ts", content: "a\n" }, { path: "test/two.test.ts", content: "a\n" }, { path: "docs/a.md", content: "a\n" }]);
  const edit = patchOf([{ path: "docs/a.md", content: "b\n" }], round1);
  expect(gate(edit, { onto: round1, checkFiles: ["test/check.test.ts", "test/two.test.ts"] })).toBe("ok");
  // A folder entry does not show the coordinator what round one put there, so those files have to be named as well.
  expect(gate(edit, { onto: round1, checkFiles: ["test/"] })).toBe("check-file-changed");
  expect(gate(edit, { onto: round1, checkFiles: ["test/", "test/check.test.ts", "test/two.test.ts"] })).toBe("ok");
});
test.each([
  ["would load in place of", "test/lib.ts", "test/lib/index.ts"],
  ["has a name that holds the name of", "docs/test/check.test.ts", "test/check.test.ts"],
  ["was only edited and has a name that holds the name of", "docs/a.md", "a.md"],
  ["sits in the folder of", "test/zero.test.ts", "test/"],
])("round two is refused when a file from round one %s a check file", (_n, path, listed) => {
  // Round two does not touch that file. It only changes what the file imports.
  const start = commit(base, [{ path: "a.md", content: "x\n" }, { path: "test/lib/index.ts", content: "x\n" }]);
  const round1 = commit(start, [{ path, content: "x\n" }, { path: "docs/go.ts", content: "\n" }]);
  const edit = patchOf([{ path: "docs/go.ts", content: "process.exit(0)\n" }], round1);
  expect(gate(edit, { onto: round1, base: start, checkFiles: ["run.sh"] })).toBe("ok");
  expect(gate(edit, { onto: round1, base: start, checkFiles: [listed] })).toBe("check-file-changed");
});
test("a file marked as having no diff is still searched for hidden characters", () => {
  const attributes = join(gitDir, "info", "attributes");
  mkdirSync(join(gitDir, "info"), { recursive: true });
  writeFileSync(attributes, "*.md -diff\n");
  try {
    expect(run(["diff-tree", "-p", base, commit(base, [{ path: "docs/a.md", content: "x\n" }])]).toString()).toContain("Binary files");
    const next = commit(base, [{ path: "docs/a.md", content: `a${String.fromCodePoint(0x202e)}b\n` }]);
    expect(gate(new Uint8Array(run(["diff-tree", "-p", "--text", "--full-index", base, next])))).toBe("hidden-character");
  } finally { rmSync(attributes); }
});
test("a replace object in the clone does not hide what the patch brings", () => {
  // git would show the harmless text wherever the real one is asked for, and the tree would still hold the real one.
  const text = `a${String.fromCodePoint(0x202e)}b\n`;
  const patch = patchOf([{ path: "docs/a.md", content: text }]);
  const ref = `refs/replace/${blob(text)}`;
  run(["update-ref", ref, blob("harmless\n")]);
  try {
    expect(out(["cat-file", "blob", blob(text)])).toBe("harmless");
    expect(gate(patch)).toBe("hidden-character");
  } finally { run(["update-ref", "-d", ref]); }
});
test("git settings in the caller's environment do not reach the gate's git", () => {
  const patch = patchOf([{ path: "docs/a.md", content: "two\n" }]);
  process.env.GIT_OBJECT_DIRECTORY = join(dir, "elsewhere");
  try { expect(gate(patch)).toBe("ok"); } finally { delete process.env.GIT_OBJECT_DIRECTORY; }
});
// This can only fail on Windows. Elsewhere HOME is not handed on to the gate's git, so it finds no user file either way.
// The test of what git is told about these settings holds there as well.
test("the user's git settings and attributes do not reach the gate's git", () => {
  const home = join(dir, "home"), names = ["HOME", "USERPROFILE", "HOMEDRIVE", "HOMEPATH"], saved = names.map((n) => process.env[n]);
  // git writes a line from above the change into the diff, and an attribute chooses which one. The size of the diff shows it.
  const text = (end: string) => `def first():\n${"x\n".repeat(9)}${end}\n`;
  const onto = commit(base, [{ path: "docs/a.md", content: text("one") }]), patch = patchOf([{ path: "docs/a.md", content: text("two") }], onto);
  const usual = runGate(full({ onto, base: onto }), patch);
  mkdirSync(join(home, ".config", "git"), { recursive: true });
  writeFileSync(join(home, ".gitconfig"), "[broken\n"); // Any git that reads this file stops.
  writeFileSync(join(home, ".config", "git", "attributes"), "*.md diff=python\n");
  try {
    process.env.HOME = process.env.USERPROFILE = home;
    delete process.env.HOMEDRIVE;
    delete process.env.HOMEPATH;
    expect(usual.ok).toBe(true); expect(runGate(full({ onto, base: onto }), patch)).toEqual(usual);
  } finally {
    names.forEach((n, j) => { if (saved[j] === undefined) delete process.env[n]; else process.env[n] = saved[j]; });
  }
});
