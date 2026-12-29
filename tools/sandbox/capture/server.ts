// The capture server. It stands where the model provider would, writes down every request Claude Code sends and
// answers from a script, so that a run reaches the tool calls whose requests need to be seen.
//   bun capture/server.ts --out <dir> --port <n> --scenario <name>
// Each request goes to <dir>/<n>.json and its body as sent to <dir>/<n>.body, values included, so that folder never goes into a repository. SIGTERM
// prints the shape of all of them, and nothing else is printed on stdout. merge.ts makes the committed shape from it.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { messageStream } from "../fakes";
import { isRecord } from "../json";

export interface Recorded { method: string; path: string; query: string; headers: Record<string, string>; body: unknown }
export interface Shape { endpoints: string[]; headers: string[]; betas: string[]; bodyFields: string[]; inner: Record<string, string[]>; messageFields: string[]; toolTypes: string[]; toolFields: string[]; blocks: Record<string, string[]>; sources: Record<string, string[]>; models: string[] }

// The body objects whose own names are recorded under "inner", next to every cache_control.
const INNER = ["thinking", "output_config", "tool_choice", "metadata"];

type Names = Map<string, Set<string>>;
const add = (into: Names, key: string, names: string[]) => into.set(key, new Set([...(into.get(key) ?? []), ...names]));
const sorted = (names: Set<string>) => [...names].sort();
const sortedEach = (map: Names) => Object.fromEntries([...map.keys()].sort().map((key) => [key, sorted(map.get(key)!)]));
const typeName = (type: unknown) => (typeof type === "string" ? type : "(none)");

// The endpoints, names, model ids, beta values and type strings the requests use, and never message text or the
// value of any other header. A tool's input and input_schema are the tool's own data, so nothing below them is read.
export function shapeOf(requests: readonly Recorded[]): Shape {
  const endpoints = new Set<string>(), headers = new Set<string>(), betas = new Set<string>(), models = new Set<string>();
  const bodyFields = new Set<string>(), messageFields = new Set<string>(), toolTypes = new Set<string>(), toolFields = new Set<string>();
  const inner: Names = new Map(), blocks: Names = new Map(), sources: Names = new Map();

  const cacheControl = (value: unknown) => {
    if (isRecord(value)) add(inner, "cache_control", Object.keys(value));
  };
  const walk = (content: unknown) => {
    if (!Array.isArray(content)) return;
    for (const block of content) {
      if (!isRecord(block)) continue;
      add(blocks, typeName(block.type), Object.keys(block));
      cacheControl(block.cache_control);
      if (isRecord(block.source)) {
        add(sources, typeName(block.source.type), Object.keys(block.source));
        if (block.source.type === "content") walk(block.source.content);
      }
      if (block.type === "tool_result") walk(block.content);
    }
  };

  for (const request of requests) {
    endpoints.add(`${request.method} ${request.path}${request.query}`);
    for (const name of Object.keys(request.headers)) headers.add(name);
    for (const beta of (request.headers["anthropic-beta"] ?? "").split(",")) if (beta.trim() !== "") betas.add(beta.trim());

    const body = request.body;
    if (!isRecord(body)) continue;
    for (const name of Object.keys(body)) bodyFields.add(name);
    if (typeof body.model === "string") models.add(body.model);
    for (const name of INNER) {
      const value = body[name];
      if (isRecord(value)) add(inner, name, Object.keys(value));
    }
    cacheControl(body.cache_control);
    walk(body.system);
    for (const message of Array.isArray(body.messages) ? body.messages : []) {
      if (!isRecord(message)) continue;
      for (const name of Object.keys(message)) messageFields.add(name);
      walk(message.content);
    }
    for (const tool of Array.isArray(body.tools) ? body.tools : []) {
      if (!isRecord(tool)) continue;
      toolTypes.add(typeName(tool.type));
      for (const name of Object.keys(tool)) toolFields.add(name);
      cacheControl(tool.cache_control);
    }
  }

  return {
    endpoints: sorted(endpoints), headers: sorted(headers), betas: sorted(betas), bodyFields: sorted(bodyFields),
    inner: sortedEach(inner), messageFields: sorted(messageFields), toolTypes: sorted(toolTypes), toolFields: sorted(toolFields),
    blocks: sortedEach(blocks), sources: sortedEach(sources), models: sorted(models),
  };
}

type Block = { type: "text"; text: string } | { type: "tool_use"; name: string; input: object };

const DONE: Block = { type: "text", text: "done" };
const use = (name: string, input: object): Block => ({ type: "tool_use", name, input });

// The tool that starts a subagent, under whichever of its names the request lists.
const agentCall = (tools: string[], extra: object): Block | null => {
  const name = tools.find((tool) => tool === "Agent" || tool === "Task");
  return name === undefined ? null : use(name, { description: "capture", prompt: "Say done.", subagent_type: "general-purpose", ...extra });
};
const bash = () => use("Bash", { command: "echo captured" });

// The first answer of each scenario, given to the first request that carries tools. null: not possible there.
const FIRST: Record<string, (tools: string[]) => Block | null> = {
  bash,
  subagent: (tools) => agentCall(tools, {}),
  "subagent-fable": (tools) => agentCall(tools, { model: "fable" }),
  // What agent-harness-core's own hooks demand of an agent call. Without it they refuse, and no subagent runs.
  "subagent-payload": (tools) => agentCall(tools, { model: "fable", isolation: "worktree", prompt: "BASE-SHA: 0000000\nSay done." }),
  websearch: () => use("WebSearch", { query: "x" }),
  "count-missing": bash,
};

// These scenarios answer every request with one status and tell the client not to try again.
const FAILURES: Record<string, { status: number; type: string }> = {
  "status-400": { status: 400, type: "invalid_request_error" },
  "status-401": { status: 401, type: "authentication_error" },
  "status-403": { status: 403, type: "permission_error" },
  "status-429": { status: 429, type: "rate_limit_error" },
  "status-529": { status: 529, type: "overloaded_error" },
};

const failure = (status: number, type: string, headers: Record<string, string> = {}) =>
  Response.json({ type: "error", error: { type, message: "capture" } }, { status, headers });

function answer(model: string, block: Block, stream: boolean): Response {
  if (stream) return messageStream(model, block);
  const content = block.type === "tool_use" ? { ...block, id: `toolu_${block.name}` } : block;
  return Response.json({
    id: "msg_fake", type: "message", role: "assistant", model, content: [content],
    stop_reason: block.type === "tool_use" ? "tool_use" : "end_turn", stop_sequence: null,
    usage: { input_tokens: 100, output_tokens: 10 },
  });
}

function parsed(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function serve(out: string, port: number, scenario: string): void {
  const requests: Recorded[] = [];
  let answered = false;

  function reply({ method, path, body }: Recorded): Response {
    const failed = FAILURES[scenario];
    if (failed !== undefined) return failure(failed.status, failed.type, { "x-should-retry": "false" });
    if (method === "POST" && path === "/v1/messages/count_tokens" && scenario !== "count-missing") return Response.json({ input_tokens: 100 });
    if (method !== "POST" || path !== "/v1/messages" || !isRecord(body)) return failure(404, "not_found_error");

    const tools = (Array.isArray(body.tools) ? body.tools : []).flatMap((tool) => (isRecord(tool) && typeof tool.name === "string" ? [tool.name] : []));
    let block = DONE;
    if (!answered && tools.length > 0) {
      const first = FIRST[scenario]!(tools);
      if (first === null) console.error(`${scenario}: the request lists no agent tool`);
      else [block, answered] = [first, true];
    }
    return answer(typeof body.model === "string" ? body.model : "", block, body.stream === true);
  }

  mkdirSync(out, { recursive: true });
  const server = Bun.serve({
    hostname: "127.0.0.1", port, idleTimeout: 0,
    fetch: async (req) => {
      const url = new URL(req.url);
      const text = await req.text();
      const body = parsed(text);
      const recorded: Recorded = { method: req.method, path: url.pathname, query: url.search, headers: Object.fromEntries(req.headers), body };
      requests.push(recorded);
      writeFileSync(join(out, `${requests.length}.json`), JSON.stringify(recorded, null, 2));
      writeFileSync(join(out, `${requests.length}.body`), text);
      return reply(recorded);
    },
  });
  process.on("SIGTERM", () => {
    process.stdout.write(`${JSON.stringify(shapeOf(requests), null, 2)}\n`, () => process.exit(0));
  });
  console.error(`capture listening on http://127.0.0.1:${server.port}`);
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { out: { type: "string" }, port: { type: "string" }, scenario: { type: "string" } } });
  const { out, port, scenario } = values;
  const names = [...Object.keys(FIRST), ...Object.keys(FAILURES)];
  if (!out || !/^[0-9]{1,5}$/.test(port ?? "") || !names.includes(scenario ?? "")) {
    console.error(`usage: server.ts --out <dir> --port <n> --scenario <${names.join("|")}>`);
    process.exit(2);
  }
  serve(out, Number(port), scenario!);
}
