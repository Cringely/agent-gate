import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { askGate, runGateChild } from "./cli";
import type { GateInput } from "./gate";

const CLI = join(import.meta.dir, "cli.ts");
const UNREADABLE = { ok: false, code: "patch-unreadable" } as const;
let dir: string, input: GateInput;
const bytes = (text: string) => new TextEncoder().encode(text);
const edit = (to: string) => bytes(`diff --git a/docs/a.md b/docs/a.md\n--- a/docs/a.md\n+++ b/docs/a.md\n@@ -1 +1 @@\n-one\n+${to}\n`);

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "sandbox-gate-cli-test-"));
  const gitDir = join(dir, "repo.git");
  Bun.spawnSync(["git", "init", "-q", "--bare", gitDir]);
  const git = (args: string[], stdin = "") => {
    const p = Bun.spawnSync(["git", "--git-dir", gitDir, "-c", "user.name=Fixture Person", "-c", "user.email=fixture@example.test", ...args], { stdin: Buffer.from(stdin) });
    if (p.exitCode !== 0) throw new Error(p.stderr.toString());
    return p.stdout.toString().trim();
  };
  const one = git(["hash-object", "-w", "--stdin"], "one\n");
  const docs = git(["mktree"], `100644 blob ${one}\ta.md\n`);
  const base = git(["commit-tree", git(["mktree"], `040000 tree ${docs}\tdocs\n100644 blob ${one}\tcheck.test.ts\n`), "-m", "x"]);
  input = { gitDir, onto: base, base, maxDiffBytes: 600_000, checkFiles: ["check.test.ts"] };
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

test("a good patch and a refused one get their answers through the child", async () => {
  const good = await runGateChild(input, edit("two"));
  if (!good.ok) throw new Error(good.code);
  expect(good.files).toEqual([{ path: "docs/a.md", isNew: false }]);
  expect(good.tree).toMatch(/^[0-9a-f]{40}$/);
  expect(await runGateChild({ ...input, checkFiles: ["docs/"] }, edit("two"))).toEqual({ ok: false, code: "check-file-changed" });
  expect(await runGateChild(input, new Uint8Array())).toEqual({ ok: false, code: "empty-patch" });
});
test("the child gets 60 seconds and 1 MiB for its answer", async () => {
  const spawn = spyOn(Bun, "spawn");
  try {
    expect(await runGateChild(input, new Uint8Array())).toEqual({ ok: false, code: "empty-patch" });
    expect(spawn.mock.calls.map((call) => call[1])).toMatchObject([{ timeout: 60_000, killSignal: "SIGKILL", maxBuffer: 1_048_576 }]);
  } finally { spawn.mockRestore(); }
});
test("a patch far over the limit is refused by its size, though the child stops reading", async () => {
  expect(await runGateChild({ ...input, maxDiffBytes: 1000 }, new Uint8Array(20_000_000).fill(0x61))).toEqual({ ok: false, code: "patch-size" });
});
test("a fault in the clone is not reported as a pass", async () => {
  expect(await runGateChild({ ...input, gitDir: join(dir, "missing") }, edit("two"))).toEqual(UNREADABLE);
});

const script = (stdin: string | Uint8Array) => {
  const p = Bun.spawnSync([process.execPath, CLI], { stdin: Buffer.from(stdin) });
  return { exit: p.exitCode, out: p.stdout.toString() };
};
test("the script reads one line and then the patch, and prints one answer", () => {
  const p = script(Buffer.concat([bytes(`${JSON.stringify(input)}\n`), edit("two")]));
  expect(p.exit).toBe(0);
  expect(p.out).toEndWith("}\n");
  expect(JSON.parse(p.out)).toMatchObject({ ok: true, files: [{ path: "docs/a.md", isNew: false }] });
});
test.each([
  ["no line at all", () => ""],
  ["a line that is not JSON", () => "x\n"],
  ["a line without its end", () => JSON.stringify(input)],
  ["a line over 64 KB", () => `${JSON.stringify({ ...input, checkFiles: ["x".repeat(65_536)] })}\n`],
  ["64 KB without a line end", () => "x".repeat(200_000)],
  ["an unknown key", () => `${JSON.stringify({ ...input, more: 1 })}\n`],
  ["a repeated key", () => `{"base":"x",${JSON.stringify(input).slice(1)}\n`],
  ["a relative folder", () => `${JSON.stringify({ ...input, gitDir: "repo.git" })}\n`],
  ["a branch name in place of an id", () => `${JSON.stringify({ ...input, onto: "master" })}\n`],
  ["an expression in place of an id", () => `${JSON.stringify({ ...input, onto: `${input.onto}^0` })}\n`],
  ["an option in place of an id", () => `${JSON.stringify({ ...input, base: "--help" })}\n`],
  ["a limit of zero", () => `${JSON.stringify({ ...input, maxDiffBytes: 0 })}\n`],
  ["a limit that is text", () => `${JSON.stringify({ ...input, maxDiffBytes: "9" })}\n`],
  ["no check file", () => `${JSON.stringify({ ...input, checkFiles: [] })}\n`],
  ["an empty check file", () => `${JSON.stringify({ ...input, checkFiles: [""] })}\n`],
  ...["gitDir", "onto", "base", "maxDiffBytes", "checkFiles"].map((k) => [`no ${k}`, () => `${JSON.stringify({ ...input, [k]: undefined })}\n`] as const),
] as const)("the script refuses %s", (_n, line) => expect(script(Buffer.concat([bytes(line()), edit("two")]))).toEqual({ exit: 1, out: "" }));

test("the script does not wait for the end of an input that is already too long", async () => {
  const open = async (text: string) => {
    const p = Bun.spawn([process.execPath, CLI], { stdin: "pipe", stdout: "pipe", stderr: "ignore", timeout: 20_000 });
    p.stdin.write(text);
    p.stdin.flush();
    const out = await new Response(p.stdout).text(); // The input is still open here.
    return { exit: await p.exited, out };
  };
  expect(await open(`${JSON.stringify({ ...input, maxDiffBytes: 10 })}\nmore than ten bytes`)).toEqual({ exit: 0, out: '{"ok":false,"code":"patch-size"}\n' });
  expect(await open("x".repeat(70_000))).toEqual({ exit: 1, out: "" });
}, 30_000);

// Stand-ins for the child, so that an answer the real one never gives can be tried.
let stubs = 0;
const ask = (code: string, limitMs = 20_000) => {
  const file = join(dir, `stub${stubs++}.ts`);
  writeFileSync(file, code);
  return askGate([process.execPath, file], input, edit("two"), limitMs);
};
const pass = { ok: true, tree: "a".repeat(40), files: [{ path: "docs/a.md", isNew: false }], diffBytes: 10 };
const say = (answer: unknown, exit = 0) => `process.stdout.write(${JSON.stringify(typeof answer === "string" ? answer : JSON.stringify(answer))}); process.exitCode = ${exit};`;

test("an exact answer is taken as it is", async () => {
  expect(await ask(say(pass))).toEqual(pass as any);
  expect(await ask(say({ ok: false, code: "mode" }))).toEqual({ ok: false, code: "mode" });
});
test.each([
  ["a pass with exit code 1", say(pass, 1)],
  ["nothing", ""],
  ["words", say("ok")],
  ["two answers", say(`${JSON.stringify(pass)}\n${JSON.stringify(pass)}`)],
  ["a repeated key", say(`{"ok":false,${JSON.stringify(pass).slice(1)}`)],
  ["an extra key", say({ ...pass, note: "read me" })],
  ["a missing key", say({ ...pass, tree: undefined })],
  ["a tree that is not an id", say({ ...pass, tree: "HEAD" })],
  ["no files", say({ ...pass, files: [] })],
  ["more files than the gate allows", say({ ...pass, files: Array.from({ length: 101 }, (_, i) => ({ path: `docs/${i}`, isNew: true })) })],
  ["a file with an extra key", say({ ...pass, files: [{ path: "docs/a.md", isNew: false, note: "x" }] })],
  ["a path the gate refuses", say({ ...pass, files: [{ path: "docs/CLAUDE.md", isNew: false }] })],
  ["a size over the limit", say({ ...pass, diffBytes: 600_001 })],
  ["a size that is not a whole number", say({ ...pass, diffBytes: 1.5 })],
  ["a refusal with a code of its own", say({ ok: false, code: "internal" })],
  ["a refusal with an extra key", say({ ok: false, code: "mode", tree: "x" })],
  ["a refusal that says ok", say({ ok: true, code: "mode" })],
  ["a file that does not say whether it is new", say({ ...pass, files: [{ path: "docs/a.md", isNew: "no" }] })],
  ["ok as text", say({ ...pass, ok: "true" })],
  ["an answer without end", `for (;;) process.stdout.write("x".repeat(65536));`],
])("%s is read as patch-unreadable", async (_n, code) => expect(await ask(code)).toEqual(UNREADABLE));

test("a child that hangs, with a child of its own, is given up at the limit", async () => {
  const started = performance.now();
  const hang = `Bun.spawnSync([process.execPath, "-e", "setTimeout(() => {}, 8000)"]);`;
  expect(await ask(hang, 1000)).toEqual(UNREADABLE);
  expect(performance.now() - started).toBeLessThan(6000);
}, 20_000);
test("no token reaches the child, from the environment or from a file in the working folder", async () => {
  const seen = join(dir, "seen.json"), work = join(dir, "work"), old = process.cwd();
  mkdirSync(work);
  writeFileSync(join(work, ".env"), "FROM_FILE=planted\n");
  process.env.GH_TOKEN = "planted";
  process.env.SOME_NEW_SECRET = "planted";
  process.chdir(work);
  try {
    expect(await ask(`await Bun.write(${JSON.stringify(seen)}, JSON.stringify(process.env)); ${say(pass)}`)).toEqual(pass as any);
  } finally {
    process.chdir(old);
    delete process.env.GH_TOKEN;
    delete process.env.SOME_NEW_SECRET;
  }
  const env = readFileSync(seen, "utf8");
  // Compared as true or false, because a failed toContain prints the whole environment.
  expect(env.includes("PATH")).toBe(true);
  expect(env.includes("planted")).toBe(false);
});
test("the child's own folder is gone afterward, also when it was stopped", async () => {
  const left = join(dir, "where.txt");
  const code = `require("node:fs").writeFileSync(${JSON.stringify(left)}, process.cwd() + "\\n" + require("node:os").tmpdir());`;
  for (const [end, limit] of [[say(pass), 20_000], ["setInterval(() => {}, 1000);", 1000]] as const) {
    await ask(code + end, limit);
    const [cwd, temp] = readFileSync(left, "utf8").split("\n");
    expect(temp).toBe(cwd!);
    expect(() => readdirSync(cwd!)).toThrow();
  }
}, 20_000);
