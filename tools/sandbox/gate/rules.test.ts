import { expect, test } from "bun:test";
import { addedLines, caseClash, hasHiddenCharacter, pathProblem, stripHidden } from "./gate";
import refused from "./refused.json";

test.each(["docs/a.md", "tools/model-currency/check.ts", "test/deep/er/x.test.ts"])("%s is fine", (p) => expect(pathProblem(p)).toBeNull());

const cases = [
  ...refused.segments.flatMap((s) => [s, `docs/deep/${s}`, `docs/${s.toUpperCase()}`, `${s}/inner.md`]),
  ...refused.prefixes.flatMap((s) => [`${s}x`, `docs/${s}ignore/a.md`, `docs/${s.toUpperCase()}hub`]),
  ...refused.suffixes.map((s) => `docs/a${s.toUpperCase()}`),
  ...refused.trees.flatMap((s) => [`${s}/x.md`, `${s.toUpperCase()}/x.md`, s]),
];
test.each(cases)("%s is refused", (p) => expect(pathProblem(p)).toBe("path-refused"));
test("the whole generated trees are on the list", () => {
  expect(pathProblem("account/claude/rules/security.md")).toBe("path-refused");
  expect(pathProblem("packs/any/skills/x/SKILL.md")).toBe("path-refused");
});
// Written out, because the cases above come from the list itself and would shrink with it.
// Every entry of the list is here, so taking any one out fails a test.
test.each(["docs/x/HEAD", "HEAD/x.md", "docs/copilot-instructions.md", "docs/CLAUDE.md", "CLAUDE.local.md", "AGENTS.md", "docs/AGENT.md", "AGENTS.override.md", "GEMINI.md", "codex.md",
  "bunfig.toml", "package.json", "package-lock.json", "npm-shrinkwrap.json", "bun.lock", "bun.lockb", "yarn.lock", "pnpm-lock.yaml", "tsconfig.json", "jsconfig.json", "test/node_modules/dep/index.js", "node_modules/dep.js", "docs/a.code-workspace",
  "tools/sandbox/gate/gate.ts", "tools/publish/cli.ts", "tools/pr-review/cli.ts", "account/claude/x.md", "patterns/x-y_z.md", "Patterns/INDEX.md", "core/claude/skills/x/SKILL.md", "core/claude/hooks/pre-push", "core/claude/rules/x.md", "core/claude/agents/x.md", "core/claude/templates/x.md", "core/claude/deps.json", "packs/x.md", "install/Install-Harness.ps1", "install/Deps.ps1", "test/preload-allowlist.ts",
  // Refused by the dot alone, so a tool that nobody has heard of is covered too.
  ".github/workflows/x.yml", ".gemini/settings.json", ".windsurf/rules/x.md", ".Some-New-Agent/rules.md", "docs/deep/er/.hidden", "docs/.git/config", ".gitattributes", ".env.local", ".mcp.json", ".npmrc"])(
  "%s stays refused, in any letter case", (p) => expect([p, p.toLowerCase(), p.toUpperCase()].map(pathProblem)).toEqual(Array(3).fill("path-refused")));
test.each(["tools/sandboxes/a.md", "docs/packs/a.md", "docs/github.md", "docs/environment.md", "docs/con-fig.md",
  "docs/v1.2.notes.md", "docs/a.b/c.md", "core/claude-notes.md", "core/x.md", "docs/user-agent.md", "install/Install-Harness.Tests.ps1", "docs/node_modules.md", "header.ts", "docs/ahead.md", "docs/head.ts", "test/other.test.ts", "test/preload-allowlist.test.ts", "docs/test/preload-allowlist.ts"])(
  "%s only looks like a refused name", (p) => expect(pathProblem(p)).toBeNull());
test.each(["a:b", "a\\b", "../x", "a/../b", "/abs", "a//b", "a/", "x.", "dir./x", "con", "docs/AUX.md", "nul.txt.md", "com1", "lpt9.md", "git~1/x", "a b", "a*", "naïve.md", "x".repeat(201)])(
  "%s is unsafe", (p) => expect(pathProblem(p)).toBe("path-unsafe"));

test("letter case clashes are found in files and folders", () => {
  expect(caseClash(["docs", "docs/a.md", "docs/b.md"])).toBe(false);
  expect(caseClash(["docs/a.md", "docs/A.md"])).toBe(true);
  expect(caseClash(["docs/a.md", "Docs/new.md"])).toBe(true);
});

// Every range the reviewer strips, plus the gaps its own comment names.
const HIDDEN: [number, number][] = [[0x00, 0x08], [0x0b, 0x1f], [0x7f, 0x9f], [0xad, 0xad], [0x61c, 0x61c], [0x180b, 0x180f], [0x200b, 0x200f],
  [0x2028, 0x202e], [0x2060, 0x2069], [0xfe00, 0xfe0f], [0xfeff, 0xfeff], [0xe0000, 0xe007f], [0xe0100, 0xe01ef],
  [0x3164, 0x3164], [0xfff9, 0xfffb]];
test("every hidden character is caught, and ordinary text is not", () => {
  for (const [from, to] of HIDDEN) for (let c = from; c <= to; c++) if (!hasHiddenCharacter(`a${String.fromCodePoint(c)}b`)) throw new Error(c.toString(16));
  expect(hasHiddenCharacter("\tplain text, naïve, 漢字")).toBe(false);
});
// Private use, the blank braille pattern and every space other than the plain one.
const ODD: [number, number][] = [[0xe000, 0xf8ff], [0xf0000, 0xffffd], [0x100000, 0x10fffd], [0x2800, 0x2800], [0xa0, 0xa0], [0x1680, 0x1680], [0x2000, 0x200a], [0x202f, 0x202f], [0x205f, 0x205f], [0x3000, 0x3000]];
test("private-use characters and odd spaces are caught, and stay in text that is only cleaned", () => {
  for (const [from, to] of ODD) for (let c = from; c <= to; c++) if (!hasHiddenCharacter(`a${String.fromCodePoint(c)}b`)) throw new Error(c.toString(16));
  expect(hasHiddenCharacter(" a b\tc ")).toBe(false);
  expect(hasHiddenCharacter(String.fromCodePoint(0x2801))).toBe(false); // Braille with a dot can be seen.
  expect(stripHidden(`a${String.fromCodePoint(0xa0)}b`)).toBe(`a${String.fromCodePoint(0xa0)}b`);
});
test("a terminal sequence is taken out of text, and tabs and lines stay", () => {
  expect(stripHidden(`a${String.fromCodePoint(0x1b)}[2J\tb\nc`)).toBe("a[2J\tb\nc");
});

test("added lines are read by the counts, not by how they look", () => {
  const diff = ["diff --git a/x b/x", "--- a/x", "+++ b/x", "@@ -1 +1,2 @@", "-old", "+++ looks like a header", "+two", "\\ No newline at end of file", "@@ -9,0 +11 @@", "+three", ""].join("\n");
  expect([...addedLines(diff)]).toEqual(["++ looks like a header", "two", "three"]);
});
test("a line of context is counted, so the next hunk and the next file are read right", () => {
  const diff = ["--- a/x", "+++ b/x", "@@ -1 +1,2 @@", " same", "+one", "@@ -9 +10,4 @@", " same", "+two", "+three", "+four", "--- a/y", "+++ b/y", "@@ -1 +1 @@", "-old", "+five", ""].join("\n");
  expect([...addedLines(diff)]).toEqual(["one", "two", "three", "four", "five"]);
});
test("the note about a missing last newline is not counted as a line", () => {
  const diff = ["@@ -1 +1 @@", "-old", "\\ No newline at end of file", "+new", "\\ No newline at end of file", ""].join("\n");
  expect([...addedLines(diff)]).toEqual(["new"]);
});
