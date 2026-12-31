// Runs merge.ts as the operator does, so what is tested is what would land in the committed file.
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkOutsideCheckout, containsTerm } from "../guard";
import { shapeOf } from "./server";

const root = mkdtempSync(join(tmpdir(), "capture-merge-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

let files = 0;
function file(content: string | Uint8Array): string {
  const path = join(root, `${files++}.json`);
  writeFileSync(path, content);
  return path;
}
const TERM = "moonflower";
const LIST = file(JSON.stringify({ terms: ["Quagmire Example", TERM], other: 1 }));

function merge(...args: string[]) {
  const run = Bun.spawnSync([process.execPath, join(import.meta.dir, "merge.ts"), ...args]);
  return { code: run.exitCode, out: run.stdout.toString(), err: run.stderr.toString() };
}
function refused(run: ReturnType<typeof merge>, why: string) {
  expect(run.out).toBe("");
  expect(run.code).toBe(1);
  expect(run.err).toContain(why);
  expect(run.err.toLowerCase()).not.toContain(TERM);
}

const shape = (header: string, body: object) =>
  shapeOf([{ method: "POST", path: "/v1/messages", query: "", headers: { [header]: "v", "anthropic-beta": "one" }, body }]);
const PLAIN = shape("accept", { model: "m", system: [{ type: "text", text: "t" }] });

test("two shapes merge into one that holds the names of both, in the order the server prints", () => {
  const other = shape("x-app", { stream: true, model: "a", system: [{ type: "text", cache_control: { ttl: "5m" } }, { type: "image", source: { type: "url" } }] });
  const run = merge(LIST, file(JSON.stringify(PLAIN)), file(JSON.stringify(other)));
  expect(run.err).toBe("");
  expect(run.code).toBe(0);
  expect(run.out).toBe(`${JSON.stringify({
    endpoints: ["POST /v1/messages"], headers: ["accept", "anthropic-beta", "x-app"], betas: ["one"], bodyFields: ["model", "stream", "system"],
    inner: { cache_control: ["ttl"] }, messageFields: [], toolTypes: [], toolFields: [],
    blocks: { image: ["source", "type"], text: ["cache_control", "text", "type"] }, sources: { url: ["type"] }, models: ["a", "m"],
  }, null, 2)}\n`);
});

test.each<[string, object]>([
  ["a header name", { ...PLAIN, headers: ["x-moonflower-id"] }],
  ["a model id", { ...PLAIN, models: ["claude-MoonFlower-1"] }],
  ["a beta value", { ...PLAIN, betas: ["moonflower-2025-01-01"] }],
  ["a model id, with two blanks in the term", { ...PLAIN, models: ["quagmire  example"] }],
  ["a type string", { ...PLAIN, blocks: { moonflower_block: ["type"] } }],
  ["a name inside a block", { ...PLAIN, blocks: { text: ["moonflower"] } }],
])("a listed term in %s is refused", (_, planted) => {
  refused(merge(LIST, file(JSON.stringify(PLAIN)), file(JSON.stringify(planted))), "hold a listed term");
});

test("a term that is listed in wide letters or with two blanks is found in plain form", () => {
  const wide = String.fromCodePoint(...[..."moonflower"].map((letter) => letter.charCodeAt(0) + 0xfee0));
  for (const [term, model] of [[wide, "claude-moonflower-1"], ["quagmire  example", "quagmire example"]])
    refused(merge(file(JSON.stringify({ terms: [term] })), file(JSON.stringify({ ...PLAIN, models: [model] }))), "hold a listed term");
});

// merge.ts refuses such a string before it asks the matcher, so the matcher is asked here.
test("the matcher finds a term that is split by a character it strips", () =>
  expect(containsTerm(`moon${String.fromCodePoint(0x200b)}flower`, TERM)).toBe(true));

// The matcher alone finds neither spelling. merge.ts would find both, but it refuses them before it looks for terms.
const SPLIT = `moon${String.fromCodePoint(0xad)}flower`, FULLWIDTH = `${String.fromCodePoint(0xff4d)}oonflower`;
test.each<[string, object]>([
  ["a soft hyphen in a header name", { ...PLAIN, headers: [SPLIT] }],
  ["a soft hyphen in a type string", { ...PLAIN, blocks: { [SPLIT]: ["type"] } }],
  ["a fullwidth letter in a model id", { ...PLAIN, models: [FULLWIDTH] }],
  ["a fullwidth letter inside a block", { ...PLAIN, blocks: { text: [FULLWIDTH] } }],
  ["a line feed in a beta value", { ...PLAIN, betas: [`one${String.fromCodePoint(10)}`] }],
  ["a delete character in a beta value", { ...PLAIN, betas: [`one${String.fromCodePoint(127)}`] }],
])("%s is refused", (_, planted) => {
  const run = merge(LIST, file(JSON.stringify(PLAIN)), file(JSON.stringify(planted)));
  refused(run, "not printable ASCII");
  for (const text of [SPLIT, FULLWIDTH]) expect(run.err).not.toContain(text);
});

test("the committed shape is in the form that merge.ts prints", () => {
  const committed = join(import.meta.dir, "shape.json");
  const run = merge(LIST, committed);
  expect(run.err).toBe("");
  expect(run.out).toBe(readFileSync(committed, "utf8"));
});

test.each<[string, () => string, string]>([
  ["that is missing", () => join(root, "absent.json"), "cannot be read"],
  ["named by a relative path", () => "terms.json", "absolute path"],
  ["that is a folder", () => root, "not a regular file"],
  // A junction on Windows, which needs no privilege. lstat reports either as a link.
  ["that is a link", () => {
    mkdirSync(join(root, "target"));
    symlinkSync(join(root, "target"), join(root, "link"), process.platform === "win32" ? "junction" : "dir");
    return join(root, "link");
  }, "symbolic link"],
  ["that is an empty file", () => file(""), "as JSON"],
  ["that is broken JSON", () => file(`{"terms":["${TERM}"`), "as JSON"],
  ["that is not UTF-8", () => file(Buffer.from(`{"terms":["Ren${String.fromCharCode(0xe9)}"]}`, "latin1")), "as JSON"],
  ["over the size limit", () => file(JSON.stringify({ terms: ["x".repeat(70_000)] })), "too large"],
  ["that is no object", () => file(`["${TERM}"]`), "not a JSON object"],
  ["without terms", () => file(`{"names":["${TERM}"]}`), 'no "terms" array'],
  ["that names nothing", () => file('{"terms":[]}'), "list is empty"],
  ["with a blank term", () => file(`{"terms":["${TERM}"," "]}`), "blank entry"],
  ["with a number", () => file(`{"terms":["${TERM}",3]}`), "non-string entry"],
  ["given twice in one file", () => file(`{"terms":["${TERM}"],"terms":["y"]}`), "repeats a key"],
  ["inside a git checkout", () => {
    mkdirSync(join(root, "checkout", ".git"), { recursive: true });
    writeFileSync(join(root, "checkout", "terms.json"), `{"terms":["${TERM}"]}`);
    return join(root, "checkout", "terms.json");
  }, "inside a git checkout"],
])("a term list %s is refused", (_, list, why) => refused(merge(list(), file(JSON.stringify(PLAIN))), why));

test("a term list below a folder that cannot be searched is refused", () => {
  const result = checkOutsideCheckout(LIST, "file", {
    lstatSync: (asked) => {
      if (asked !== LIST) throw Object.assign(new Error("denied"), { code: "EACCES" });
      return { isSymbolicLink: () => false, isFile: () => true, isDirectory: () => false };
    },
  });
  expect(result.ok ? "" : result.reason).toContain("cannot be checked");
});

const without = ({ models, ...rest }: typeof PLAIN) => rest;
test.each<[string, string | Uint8Array]>([
  ["that is an empty file", ""],
  ["that is not UTF-8", Buffer.from(JSON.stringify({ ...PLAIN, headers: [`Ren${String.fromCharCode(0xe9)}`] }), "latin1")],
  ["that is no object", "[]"],
  ["that lacks a field", JSON.stringify(without(PLAIN))],
  ["with a field of its own", JSON.stringify({ ...PLAIN, [TERM]: [] })],
  ["with a number for a name", JSON.stringify({ ...PLAIN, headers: ["accept", 1] })],
  ["with names where names by type belong", JSON.stringify({ ...PLAIN, blocks: ["text"] })],
  ["with a string where names belong", JSON.stringify({ ...PLAIN, blocks: { text: TERM } })],
])("a shape %s is refused", (_, content) => refused(merge(LIST, file(JSON.stringify(PLAIN)), file(content)), "shape 2 "));

test("a shape that is missing is refused", () => refused(merge(LIST, join(root, "absent.json")), "shape 1 "));

test("a call without a shape is refused", () => {
  const run = merge(LIST);
  expect([run.code, run.out]).toEqual([2, ""]);
  expect(run.err).toContain("usage:");
});
