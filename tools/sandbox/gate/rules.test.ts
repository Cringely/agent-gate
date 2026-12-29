import { expect, test } from "bun:test";
import { addedLines, caseClash, hasHiddenCharacter, pathProblem, stripHidden } from "./gate";
import refused from "./refused.json";

test.each(["docs/a.md", "patterns/x-y_z.md", "tools/model-currency/check.ts", "test/deep/er/x.test.ts"])("%s is fine", (p) => expect(pathProblem(p)).toBeNull());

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
test.each([".github/workflows/x.yml", ".gitattributes", "docs/.git/config", ".env.local", ".claude/settings.json", ".mcp.json", "docs/CLAUDE.md", "AGENTS.md",
  "package.json", "bun.lock", "bunfig.toml", "tsconfig.json", ".npmrc", "tools/sandbox/gate/gate.ts", "tools/publish/cli.ts", "tools/pr-review/cli.ts", "core/claude/skills/x/SKILL.md"])(
  "%s stays on the list", (p) => expect(pathProblem(p)).toBe("path-refused"));
test.each(["tools/sandboxes/a.md", "docs/packs/a.md", "docs/github.md", "docs/environment.md", "docs/con-fig.md"])(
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
