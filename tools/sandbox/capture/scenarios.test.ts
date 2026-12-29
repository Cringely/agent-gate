// Runs the capture server as run.sh does and talks to it over HTTP, so what is tested is what Claude Code gets.
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const running: { proc: Bun.Subprocess; out: string }[] = [];

afterEach(async () => {
  for (const { proc, out } of running.splice(0)) {
    proc.kill();
    await proc.exited;
    rmSync(out, { recursive: true, force: true });
  }
});

async function capture(scenario: string) {
  const out = mkdtempSync(join(tmpdir(), "capture-test-"));
  const proc = Bun.spawn(
    [process.execPath, join(import.meta.dir, "server.ts"), "--out", out, "--port", "0", "--scenario", scenario],
    { stdout: "pipe", stderr: "pipe" },
  );
  running.push({ proc, out });
  let said = "";
  for await (const chunk of proc.stderr) {
    said += new TextDecoder().decode(chunk);
    const url = said.match(/http:\/\/127\.0\.0\.1:[0-9]+/)?.[0];
    if (url === undefined) continue;
    const post = (path: string, body: object) => fetch(`${url}${path}`, { method: "POST", body: JSON.stringify(body) });
    return { out, proc, post };
  }
  throw new Error(`the capture server did not start: ${said}`);
}

const withTools = (...names: string[]) => ({ model: "m", stream: true, messages: [], tools: names.map((name) => ({ name, input_schema: {} })) });
const main = withTools("Bash", "Agent", "WebSearch");

// The one block of a streamed answer: its text, or the tool it calls and with what.
async function block(response: Response) {
  expect(response.status).toBe(200);
  const events = (await response.text()).split("\n").filter((l) => l.startsWith("data: ")).map((l) => JSON.parse(l.slice(6)));
  const start = events.find((e) => e.type === "content_block_start").content_block;
  const delta = events.find((e) => e.type === "content_block_delta").delta;
  return start.type === "tool_use" ? { tool: start.name, input: JSON.parse(delta.partial_json) } : { text: delta.text };
}

const BASH = { tool: "Bash", input: { command: "echo captured" } };
const DONE = { text: "done" };
const AGENT_INPUT = { description: "capture", prompt: "Say done.", subagent_type: "general-purpose" };

test.each([
  ["bash", BASH],
  ["subagent", { tool: "Agent", input: AGENT_INPUT }],
  ["subagent-fable", { tool: "Agent", input: { ...AGENT_INPUT, model: "fable" } }],
  ["subagent-payload", { tool: "Agent", input: { ...AGENT_INPUT, model: "fable", isolation: "worktree", prompt: "BASE-SHA: 0000000\nSay done." } }],
  ["websearch", { tool: "WebSearch", input: { query: "x" } }],
])("%s: the first request with tools gets the tool call, later ones get text", async (scenario, first) => {
  const { post } = await capture(scenario);
  expect(await block(await post("/v1/messages", { model: "m", stream: true, messages: [] }))).toEqual(DONE);
  expect((await (await post("/v1/messages/count_tokens", main)).json()).input_tokens).toBeNumber();
  expect(await block(await post("/v1/messages?beta=true", main))).toEqual(first);
  expect(await block(await post("/v1/messages?beta=true", main))).toEqual(DONE);
});

test("the agent tool is called by the name the request lists", async () => {
  const { post } = await capture("subagent");
  expect(await block(await post("/v1/messages", withTools("Task")))).toEqual({ tool: "Task", input: AGENT_INPUT });
});

test("a request that is not streamed gets the same answers as one message", async () => {
  const { post } = await capture("bash");
  const whole = { ...main, stream: false };
  const first = await (await post("/v1/messages", whole)).json();
  expect(first.stop_reason).toBe("tool_use");
  expect(first.content[0]).toMatchObject({ type: "tool_use", name: "Bash", input: { command: "echo captured" } });
  const later = await (await post("/v1/messages", whole)).json();
  expect(later.content).toEqual([{ type: "text", text: "done" }]);
});

test("count-missing: count_tokens is not found and messages go on as for bash", async () => {
  const { post } = await capture("count-missing");
  expect((await post("/v1/messages/count_tokens", main)).status).toBe(404);
  expect(await block(await post("/v1/messages", main))).toEqual(BASH);
  expect(await block(await post("/v1/messages", main))).toEqual(DONE);
});

test.each([400, 401, 403, 429, 529])("status-%i: every answer is that status and asks for no retry", async (status) => {
  const { post } = await capture(`status-${status}`);
  for (const response of [await post("/v1/messages", main), await post("/v1/messages", main)]) {
    expect(response.status).toBe(status);
    expect(response.headers.get("x-should-retry")).toBe("false");
    expect((await response.json()).type).toBe("error");
  }
});

test("each request is written down whole, numbered in the order it came", async () => {
  const { post, out } = await capture("bash");
  await post("/v1/messages?beta=true", main);
  expect((await post("/v1/other", { a: 1 })).status).toBe(404);
  expect(readFileSync(join(out, "1.body"), "utf8")).toBe(JSON.stringify(main));
  const read = (n: number) => JSON.parse(readFileSync(join(out, `${n}.json`), "utf8"));
  expect(read(1)).toMatchObject({ method: "POST", path: "/v1/messages", query: "?beta=true", body: main });
  expect(read(1).headers.host).toStartWith("127.0.0.1:");
  expect(read(2)).toMatchObject({ path: "/v1/other", query: "", body: { a: 1 } });
});

test.each([
  ["no scenario", ["--out", "x", "--port", "1"]],
  ["an unknown scenario", ["--out", "x", "--port", "1", "--scenario", "nope"]],
  ["a port that is no number", ["--out", "x", "--port", "a", "--scenario", "bash"]],
])("%s is refused", (_, args) => {
  const run = Bun.spawnSync([process.execPath, join(import.meta.dir, "server.ts"), ...args]);
  expect(run.exitCode).toBe(2);
  expect(run.stderr.toString()).toContain("usage:");
});

// Windows ends a process on SIGTERM without running its handler, so this runs on Linux, where captures run.
test.skipIf(process.platform === "win32")("SIGTERM prints the shape of everything received", async () => {
  const { post, proc } = await capture("bash");
  await post("/v1/messages?beta=true", main);
  proc.kill("SIGTERM");
  const shape = JSON.parse(await new Response(proc.stdout as ReadableStream).text());
  expect(shape.endpoints).toEqual(["POST /v1/messages?beta=true"]);
  expect(shape.models).toEqual(["m"]);
  expect(await proc.exited).toBe(0);
});
