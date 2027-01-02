import { expect, test } from "bun:test";
import shape from "../capture/shape.json";
import { RULES, checkRequest, type Rules } from "./rules";

const MODEL = Object.keys(RULES.models)[0]!;
const good = (): any => ({
  model: MODEL, max_tokens: 1000, stream: true,
  system: [{ type: "text", text: "s", cache_control: { type: "ephemeral" } }],
  messages: [{ role: "user", content: [{ type: "text", text: "~" }] }],
  tools: [{ name: "Bash", description: "d", input_schema: { type: "object" } }],
});
const send = (body: unknown, o: { headers?: Record<string, string>; path?: string; query?: string; method?: string; raw?: string | Uint8Array; rules?: Rules } = {}) =>
  checkRequest({
    method: o.method ?? "POST", path: o.path ?? "/v1/messages", query: o.query ?? "?beta=true",
    headers: new Headers({ "content-type": "application/json", "anthropic-version": "2023-06-01", ...o.headers }),
    body: o.raw instanceof Uint8Array ? o.raw : new TextEncoder().encode(o.raw ?? JSON.stringify(body)),
  }, o.rules);
const code = (r: ReturnType<typeof send>) => (r.ok ? "ok" : r.code);
const change = (fn: (b: any) => void) => { const b = good(); fn(b); return code(send(b)); };
const block = (b: object) => change((x) => { x.messages[0].content = [b]; });
// The lists as they would be if pictures and documents were let in again. The rule for what they may carry stays for that day.
const MEDIA: Rules = { ...RULES, blocks: { ...RULES.blocks, image: ["type", "source", "cache_control"], document: ["type", "source", "title", "context", "citations", "cache_control"] } };
const media = (b: object, field: "messages" | "system" = "messages") => {
  const body = good();
  if (field === "system") body.system = [b]; else body.messages[0].content = [b];
  return code(send(body, { rules: MEDIA }));
};

test("a plain request passes and the client's credential is dropped", () => {
  const r = send(good(), { headers: { authorization: "Bearer other", "x-api-key": "other" } });
  if (!r.ok) throw new Error(r.code);
  expect(r.kind).toBe("messages");
  expect(r.headers.get("authorization")).toBeNull();
  expect(r.headers.get("x-api-key")).toBeNull();
  expect(r.headers.get("anthropic-version")).toBe("2023-06-01");
});

test("every listed header goes out with its own value, except exactly these", () => {
  const dropped = ["accept-encoding", "authorization", "connection", "content-length", "content-type", "host", "x-api-key"];
  const sent = { ...Object.fromEntries(Object.keys(RULES.headers).map((name) => [name, "v"])), "anthropic-beta": RULES.betas.join(",") };
  const r = send(good(), { headers: sent });
  if (!r.ok) throw new Error(r.code);
  expect(Object.fromEntries(r.headers)).toEqual(Object.fromEntries(Object.entries(sent).filter(([name]) => !dropped.includes(name))));
});

test.each([
  ["GET", () => code(send(good(), { method: "GET" })), "endpoint"],
  ["the batches endpoint", () => code(send(good(), { path: "/v1/messages/batches" })), "endpoint"],
  ["the files endpoint", () => code(send(good(), { path: "/v1/files" })), "endpoint"],
  ["a doubled slash", () => code(send(good(), { path: "//v1/messages" })), "endpoint"],
  ["an unknown query", () => code(send(good(), { query: "?beta=true&x=1" })), "endpoint"],
  ["an unknown header", () => code(send(good(), { headers: { "x-new": "1" } })), "header"],
  ["an encoded body", () => code(send(good(), { headers: { "content-encoding": "gzip" } })), "header"],
  ["an unknown beta beside a known one", () => code(send(good(), { headers: { "anthropic-beta": `${RULES.betas[0]},files-api-2025-04-14` } })), "beta"],
  ["the broker's own OAuth beta, sent by the worker", () => code(send(good(), { headers: { "anthropic-beta": RULES.oauthBeta } })), "beta"],
  ["the beta that lets the provider pick another model", () => code(send(good(), { headers: { "anthropic-beta": "server-side-fallback-2026-06-01" } })), "beta"],
  ["a body over the limit", () => code(send(good(), { rules: { ...RULES, maxBodyBytes: 10 } })), "body-size"],
  ["a body that is not UTF-8", () => {
    const raw = new TextEncoder().encode(JSON.stringify(good())); raw[raw.indexOf("~".charCodeAt(0))] = 255;
    return code(send(null, { raw }));
  }, "json"],
  ["text that is not JSON", () => code(send(null, { raw: "{" })), "json"],
  ["a byte order mark, which a decoder would drop from the text but not from what is sent", () => code(send(null, { raw: String.fromCodePoint(0xfeff) + JSON.stringify(good()) })), "json"],
  ["a list", () => code(send([])), "json"],
  ["a repeated key", () => code(send(null, { raw: `{"tools":[{"type":"web_search_20250305"}],${JSON.stringify(good()).slice(1)}` })), "json"],
  ["mcp servers", () => change((b) => { b.mcp_servers = []; }), "field"],
  ["a container", () => change((b) => { b.container = "c"; }), "field"],
  ["other models for the provider to fall back to", () => change((b) => { b.fallbacks = [{ model: MODEL }]; }), "field"],
  ["the token of a fallback credit, which Claude Code never sent", () => change((b) => { b.fallback_credit_token = "t"; }), "field"],
  ["an unknown name inside thinking", () => change((b) => { b.thinking = { type: "adaptive", extra: 1 }; }), "field"],
  ["thinking that is not an object", () => change((b) => { b.thinking = ["adaptive"]; }), "field"],
  ["an unknown name inside cache_control", () => change((b) => { b.system[0].cache_control.extra = 1; }), "block"],
  ["an unknown name inside a tool call's cache_control", () => block({ ...USE, cache_control: { type: "ephemeral", extra: 1 } }), "block"],
  ["a cache_control on a tool", () => change((b) => { b.tools[0].cache_control = { type: "ephemeral" }; }), "tool"],
  ["an unknown name inside a tool's cache_control, once tools may carry one", () => {
    const body = good(); body.tools[0].cache_control = { extra: 1 };
    return code(send(body, { rules: { ...RULES, toolFields: [...RULES.toolFields, "cache_control"] } }));
  }, "tool"],
  ["messages that are not a list", () => change((b) => { b.messages = {}; }), "field"],
  ["an unknown name in a message", () => change((b) => { b.messages[0].extra = 1; }), "field"],
  ["a message that is not an object", () => change((b) => { b.messages.push("m"); }), "field"],
  ["content that is one block and not a list", () => change((b) => { b.messages[0].content = { type: "text", text: "t" }; }), "block"],
  ["a system prompt that is one block and not a list", () => change((b) => { b.system = { type: "text", text: "t" }; }), "block"],
  ["an unknown model", () => change((b) => { b.model = "other"; }), "model"],
  ["an inherited name as model", () => change((b) => { b.model = "constructor"; }), "model"],
  ["no max_tokens", () => change((b) => { delete b.max_tokens; }), "max-tokens"],
  ["max_tokens over the limit", () => change((b) => { b.max_tokens = RULES.maxTokens + 1; }), "max-tokens"],
  ["a negative max_tokens, which would lower the held cost", () => change((b) => { b.max_tokens = -1; }), "max-tokens"],
  ["web search", () => change((b) => { b.tools.push({ type: "web_search_20260209", name: "w" }); }), "tool"],
  ["web fetch", () => change((b) => { b.tools.push({ type: "web_fetch_20250910", name: "w" }); }), "tool"],
  ["code execution", () => change((b) => { b.tools.push({ type: "code_execution_20250825", name: "c" }); }), "tool"],
  ["an undated tool search", () => change((b) => { b.tools.push({ type: "tool_search_tool_regex", name: "t" }); }), "tool"],
  ["an mcp toolset", () => change((b) => { b.tools.push({ type: "mcp_toolset", mcp_server_name: "m" }); }), "tool"],
  ["an unknown tool field", () => change((b) => { b.tools[0].allowed_callers = []; }), "tool"],
  ["tools that are not a list", () => change((b) => { b.tools = {}; }), "tool"],
  ["a tool that is not an object", () => change((b) => { b.tools.push("t"); }), "tool"],
  ["a tool whose type is null", () => change((b) => { b.tools[0].type = null; }), "tool"],
  ["an image by address", () => media({ type: "image", source: { type: "url", url: "https://example.test/a.png" } }), "source"],
  ["a stored file", () => media({ type: "document", source: { type: "file", file_id: "f" } }), "source"],
  ["an address beside inline data", () => media({ type: "image", source: { type: "base64", data: "", url: "https://example.test" } }), "source"],
  ["a source that is a string", () => media({ type: "image", source: "https://example.test/a.png" }), "source"],
  ["a source that is a list", () => media({ type: "image", source: [{ type: "url", url: "u" }] }), "source"],
  ["a source without a type", () => media({ type: "image", source: { url: "u" } }), "source"],
  ["an address inside a tool result", () => media({ type: "tool_result", tool_use_id: "t", content: [{ type: "image", source: { type: "url", url: "u" } }] }), "source"],
  ["an address inside a content source inside a tool result", () => media({ type: "tool_result", tool_use_id: "t", content: [{ type: "document", source: { type: "content", content: [{ type: "image", source: { type: "url", url: "u" } }] } }] }), "source"],
  ["a stored file in the system prompt", () => media({ type: "document", source: { type: "file", file_id: "f" } }, "system"), "source"],
  ["a picture", () => block({ type: "image", source: { type: "base64", media_type: "image/png", data: "" } }), "block"],
  ["a document", () => block({ type: "document", source: { type: "text", media_type: "text/plain", data: "" } }), "block"],
  ["a picture inside a tool result", () => block({ type: "tool_result", tool_use_id: "t", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: "" } }] }), "block"],
  ["an unknown block type", () => block({ type: "container_upload", file_id: "f" }), "block"],
  ["an inherited name as block type", () => block({ type: "constructor" }), "block"],
  ["a block that is not an object", () => change((b) => { b.messages[0].content.push("t"); }), "block"],
  ["a provider tool's own block", () => block({ type: "server_tool_use", id: "s", name: "web_search", input: {} }), "block"],
  ["an unknown block field", () => block({ type: "text", text: "t", file_id: "f" }), "block"],
  ["blocks nested past the limit", () => { let b: object = { type: "text", text: "t" }; for (let i = 0; i < 9; i++) b = { type: "tool_result", tool_use_id: "t", content: [b] }; return block(b); }, "block"],
  ["content sources nested past the limit", () => { let b: object = { type: "text", text: "t" }; for (let i = 0; i < 9; i++) b = { type: "document", source: { type: "content", content: [b] } }; return media(b); }, "block"],
])("%s is refused", (_name, run, expected) => expect(run()).toBe(expected));

// Every field that holds a word, a text or a yes or no, with something else in it.
const OBJECT = { type: "image", source: { type: "url", url: "https://example.test/a.png" } };
const held = (b: object, field: string, value: unknown) => block({ ...b, [field]: value });
const USE = { type: "tool_use", id: "t", name: "Read", input: {} }, RESULT = { type: "tool_result", tool_use_id: "t" };
test.each<[string, (value: unknown) => string, string]>([
  ["role", (v) => change((b) => { b.messages[0].role = v; }), "field"],
  ["stream", (v) => change((b) => { b.stream = v; }), "field"],
  ["thinking.type", (v) => change((b) => { b.thinking = { type: v }; }), "field"],
  ["output_config.effort", (v) => change((b) => { b.output_config = { effort: v }; }), "field"],
  ["metadata.user_id", (v) => change((b) => { b.metadata = { user_id: v }; }), "field"],
  ["text", (v) => held({ type: "text" }, "text", v), "block"],
  ["text in the system prompt", (v) => change((b) => { b.system[0].text = v; }), "block"],
  ["cache_control.type", (v) => held({ type: "text", text: "t" }, "cache_control", { type: v }), "block"],
  ["cache_control.ttl", (v) => held({ type: "text", text: "t" }, "cache_control", { type: "ephemeral", ttl: v }), "block"],
  ["thinking", (v) => held({ type: "thinking", signature: "s" }, "thinking", v), "block"],
  ["signature", (v) => held({ type: "thinking", thinking: "t" }, "signature", v), "block"],
  ["redacted data", (v) => held({ type: "redacted_thinking" }, "data", v), "block"],
  ["a tool call's id", (v) => held(USE, "id", v), "block"],
  ["a tool call's name", (v) => held(USE, "name", v), "block"],
  ["tool_use_id", (v) => held(RESULT, "tool_use_id", v), "block"],
  ["is_error", (v) => held(RESULT, "is_error", v), "block"],
  ["a tool's name", (v) => change((b) => { b.tools[0].name = v; }), "tool"],
  ["a tool's description", (v) => change((b) => { b.tools[0].description = v; }), "tool"],
  ["a source's data", (v) => media({ type: "image", source: { type: "base64", media_type: "image/png", data: v } }), "source"],
  ["max_tokens of a count", (v) => code(send({ ...good(), max_tokens: v }, { path: "/v1/messages/count_tokens" })), "max-tokens"],
])("%s is refused when it holds an object, a list or a value of another kind", (name, run, expected) => {
  for (const value of [OBJECT, [OBJECT], name === "is_error" || name === "stream" ? "true" : true]) expect(run(value)).toBe(expected);
});
test.each(["role", "content"])("a message without %s is refused", (name) => expect(change((b) => { delete b.messages[0][name]; })).toBe("field"));
test("what the provider's docs allow in these fields passes", () => {
  for (const fill of [
    (b: any) => { b.metadata = { user_id: null }; b.output_config = { effort: null }; },
    (b: any) => { b.metadata = { user_id: "u" }; b.output_config = { effort: "medium" }; b.thinking = { type: "adaptive" }; b.stream = false; },
    (b: any) => { b.system = "s"; b.messages[0].content = [{ type: "text", text: "t", cache_control: { type: "ephemeral", ttl: "1h" }, citations: null }, { type: "text", text: "t", cache_control: null }]; },
    (b: any) => { b.messages[0].content = [{ ...RESULT, is_error: true, content: "t" }, { ...RESULT, is_error: false }]; },
  ]) expect(change(fill)).toBe("ok");
});

// Every field and every kind of value in the requests of real Claude Code that were held against these rules, see "What the
// capture showed" in the README. All values are made up. The mark on a tool call and the last beta value come with the request
// for a summary of a long conversation, and the beta value also after a stopped answer.
test("a request with the fields and the kinds of values that Claude Code sends passes", () => {
  const ephemeral = { type: "ephemeral" };
  const body = {
    model: MODEL, max_tokens: 32000, stream: true, thinking: { type: "adaptive" }, output_config: { effort: "medium" }, metadata: { user_id: "u" },
    system: [{ type: "text", text: "s" }, { type: "text", text: "s", cache_control: ephemeral }],
    tools: [{ name: "Read", description: "d", input_schema: { type: "object", properties: { a: { type: "string" } }, required: ["a"], additionalProperties: false } }],
    messages: [
      { role: "user", content: [{ type: "text", text: "t" }, { type: "text", text: "t", cache_control: ephemeral }] },
      { role: "system", content: "s" },
      { role: "assistant", content: [
        { type: "thinking", thinking: "t", signature: "s" }, { type: "redacted_thinking", data: "d" }, { type: "text", text: "t", citations: null },
        { type: "tool_use", id: "a", name: "Read", input: { a: "x", b: 1, c: [null, true] } }, { type: "tool_use", id: "b", name: "Read", input: {}, cache_control: ephemeral },
      ] },
      { role: "user", content: [
        { type: "tool_result", tool_use_id: "a", content: "t", is_error: true },
        { type: "tool_result", tool_use_id: "b", content: [{ type: "text", text: "t" }], is_error: false, cache_control: ephemeral },
      ] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "c", content: [{ type: "text", text: "t" }] }] },
    ],
  };
  expect(code(send(body, { headers: { ...Object.fromEntries(shape.headers.map((name) => [name, "v"])), "anthropic-beta": "claude-code-20250219,interleaved-thinking-2025-05-14,effort-2025-11-24,fallback-credit-2026-06-01" } }))).toBe("ok");
});

// The tool's input as text, because JSON.stringify would write an escaped key plain.
const input = (raw: string) => {
  const body = JSON.stringify({ ...good(), messages: [{ role: "user", content: [{ type: "tool_use", id: "t", name: "Write", input: "~" }] }] });
  return code(send(null, { raw: body.replace('"~"', () => raw) }));
};
const ESCAPED_9 = `${String.fromCharCode(92)}u0039`;
test.each([
  ["one digit", '{"9":0}'],
  ["the dearest one", '[{"999":0}]'],
  ["the largest list index", '{"4294967294":0}'],
  ["written as escapes", `{"${ESCAPED_9.repeat(3)}":0}`],
  ["half written as escapes", `{"9${ESCAPED_9}9":0}`],
  ["beside another key, with space before the colon", '{"a":0,"999" :0}'],
  ["after a very long run of digits, on which a pattern without a limit gives up", `["${"1".repeat(3_000_000)}",{"999":0}]`],
])("a key that is a number is refused, because it can take a thousand times its size in memory: %s", (_name, raw) => expect(input(raw)).toBe("json"));
test("numbers in values, in file text and inside longer keys are not such a key", () => {
  for (const value of [["999", 999, { a: "999" }], { content: JSON.stringify({ 999: 0 }) }, { "9a": 0, a9: 0, "-9": 0, "9.5": 0 }]) expect(input(JSON.stringify(value))).toBe("ok");
});

test("counting tokens needs no max_tokens and is reported as its own kind", () => {
  const { max_tokens: _, ...body } = good();
  const r = send(body, { path: "/v1/messages/count_tokens" });
  expect(r.ok && [r.kind, r.maxTokens]).toEqual(["count", 0]);
});

test("words that look like a source inside a tool call are only data", () => {
  expect(block({ type: "tool_use", id: "t", name: "Write", input: { source: { type: "url", url: "u" }, type: "file" } })).toBe("ok");
});

test("a system message, a tool of type custom, and what an answer brings back all pass", () => {
  expect(change((b) => {
    b.messages.push({ role: "system", content: "s" }, { role: "assistant", content: [
      { type: "thinking", thinking: "t", signature: "s" }, { type: "redacted_thinking", data: "d" },
      { type: "tool_use", id: "t", name: "Read", input: {}, caller: { type: "direct" } },
    ] }, { role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: [{ type: "text", text: "t" }] }] });
    b.tools.push({ type: "custom", name: "Read", input_schema: { type: "object" } });
  })).toBe("ok");
});
test("inline pictures and documents would pass if the lists named them", () => {
  expect(media({ type: "tool_result", tool_use_id: "t", content: [
    { type: "image", source: { type: "base64", media_type: "image/png", data: "" } },
    { type: "document", source: { type: "content", content: [{ type: "text", text: "t" }] } },
  ] })).toBe("ok");
});

test("everything the pinned Claude Code was seen to send is allowed", () => {
  for (const endpoint of shape.endpoints) {
    const [method, target] = endpoint.split(" ") as [string, string];
    const url = new URL(target, "http://broker");
    expect(code(send(good(), { method, path: url.pathname, query: url.search }))).toBe("ok");
  }
  for (const name of shape.headers) expect(Object.keys(RULES.headers)).toContain(name);
  // The broker adds the OAuth beta itself in subscription mode, so a worker has no reason to send it.
  for (const name of shape.betas) expect([...RULES.betas, RULES.oauthBeta]).toContain(name);
  for (const name of shape.bodyFields) expect(RULES.bodyFields).toContain(name);
  for (const name of shape.models) expect(Object.keys(RULES.models)).toContain(name);
  for (const [type, fields] of Object.entries(shape.blocks)) for (const f of fields as string[]) expect(RULES.blocks[type]).toContain(f);
  for (const [name, fields] of Object.entries(shape.inner)) for (const f of fields as string[]) expect(RULES.inner[name]).toContain(f);
  for (const name of shape.messageFields) expect(RULES.messageFields).toContain(name);
  for (const name of shape.toolFields) expect(RULES.toolFields).toContain(name);
  // "(none)" is a tool without a type, which the plain request above carries.
  for (const name of shape.toolTypes) if (name !== "(none)") expect(RULES.toolTypes).toContain(name);
  for (const [type, fields] of Object.entries(shape.sources)) for (const f of fields as string[]) expect(RULES.sources[type]).toContain(f);
});

// The scripted answers of the capture could not cause these, so they are not in shape.json. They were read in the provider's docs.
// Changed copies of the capture server have drawn the beta value and the cache_control of a tool call from real Claude Code since.
// A name that is neither captured nor listed here does not belong in rules.json.
test("the names on the lists that no capture showed are exactly these", () => {
  const unseen = (allowed: string[], seen: string[] = []) => allowed.filter((name) => !seen.includes(name));
  const unseenEach = (allowed: Record<string, string[]>, seen: Record<string, string[]>) =>
    Object.fromEntries(Object.entries(allowed).map(([key, names]) => [key, unseen(names, seen[key])] as const).filter(([, names]) => names.length > 0));
  // Every pair of path and query that the rules let through.
  const endpoints = RULES.endpoints.flatMap((e) => RULES.queries.map((query) => `POST ${e.path}${query}`));
  expect({
    endpoints: unseen(endpoints, shape.endpoints),
    headers: unseen(Object.keys(RULES.headers), shape.headers), betas: unseen(RULES.betas, shape.betas),
    bodyFields: unseen(RULES.bodyFields, shape.bodyFields), models: unseen(Object.keys(RULES.models), shape.models),
    inner: unseenEach(RULES.inner, shape.inner), messageFields: unseen(RULES.messageFields, shape.messageFields),
    toolTypes: unseen(RULES.toolTypes, shape.toolTypes), toolFields: unseen(RULES.toolFields, shape.toolFields),
    blocks: unseenEach(RULES.blocks, shape.blocks), sources: unseenEach(RULES.sources, shape.sources),
  }).toEqual({
    endpoints: ["POST /v1/messages/count_tokens?beta=true"],
    headers: ["x-claude-code-parent-agent-id"], betas: ["fallback-credit-2026-06-01"], bodyFields: [], models: [], inner: {}, messageFields: [],
    // The docs' name for a tool the client runs. Leaving the type out, as Claude Code does, means the same.
    toolTypes: ["custom"], toolFields: ["type"],
    blocks: {
      text: ["citations"],
      thinking: ["type", "thinking", "signature"],
      redacted_thinking: ["type", "data"],
      tool_use: ["caller", "cache_control"],
    },
    // No block on the lists can carry a source.
    sources: { base64: ["type", "media_type", "data"], text: ["type", "media_type", "data"], content: ["type", "content"] },
  });
});

test("no provider-run tool, address, stored file or Fable model is on the lists", () => {
  expect(RULES.toolTypes).toEqual(["custom"]);
  expect(Object.keys(RULES.sources).sort()).toEqual(["base64", "content", "text"]);
  expect(RULES.bodyFields).not.toContain("mcp_servers");
  expect(Object.keys(RULES.models).filter((id) => id.includes("fable"))).toEqual([]);
});
// In dollars for a million tokens. A price that is too low lets a run pass its budget, and no other test would notice.
test("the prices are those that were read on the provider's page on 2026-12-31", () =>
  expect(RULES.models).toEqual({
    "claude-opus-5-6": { input: 4, cacheWrite: 8, cacheRead: 0.2, output: 20 },
    "claude-sonnet-5-6": { input: 2, cacheWrite: 4, cacheRead: 0.1, output: 10 },
    "claude-haiku-5-5": { input: 0.5, cacheWrite: 1, cacheRead: 0.05, output: 2.5 },   // the row for prompts over 100,000 tokens
  }));
