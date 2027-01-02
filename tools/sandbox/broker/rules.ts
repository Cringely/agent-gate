// Decides whether one request may leave the sandbox. It accepts only names on the lists in rules.json and
// never edits a body: what was checked is byte for byte what is sent. A repeated key is refused, because
// this parser and the provider's could each keep a different one.
import { hasRepeatedKey, isRecord } from "../json";
import json from "./rules.json";

export type Kind = "messages" | "count";
export interface Price { input: number; cacheWrite: number; cacheRead: number; output: number }
export interface Rules { version: 1; claudeCode: string; refusalStatus: number; endpoints: { path: string; kind: Kind }[]; queries: string[]; models: Record<string, Price>; headers: Record<string, "pass" | "drop">; betas: string[]; oauthBeta: string; bodyFields: string[]; inner: Record<string, string[]>; messageFields: string[]; toolTypes: string[]; toolFields: string[]; blocks: Record<string, string[]>; sources: Record<string, string[]>; maxTokens: number; maxBodyBytes: number }
export const RULE_CODES = ["endpoint", "header", "beta", "body-size", "json", "field", "model", "max-tokens", "tool", "block", "source"] as const;
export type RuleCode = (typeof RULE_CODES)[number];
export interface Incoming { method: string; path: string; query: string; headers: Headers; body: Uint8Array }
export type Checked = { ok: true; kind: Kind; model: string; maxTokens: number; headers: Headers } | { ok: false; code: RuleCode };

// Every name in rules.json comes from capture/shape.json, except those no capture could show, which were read in the
// provider's docs. rules.test.ts lists them.
export const RULES = json as Rules;
const MAX_DEPTH = 5;
// A key that is a whole number, also when its digits are written as escapes. Bun keeps such keys as a list with room up to
// the number, so the 9 bytes {"999":0} take 8 KB and one body of 1 MB took all the memory the broker may use. In valid
// JSON a string before a colon is always a key. The limit of ten digits is the longest a list index can be, and without
// one the pattern gives up on a string of some million digits and finds nothing behind it.
const NUMBER_KEY = /"(?:\d|\\u003\d){1,10}"\s*:/;

// The fields that may hold an object or a list. A tool's input and input_schema are the tool's own data and are not looked
// into, and neither are citations and caller. The others have a check of their own below.
const NESTED = ["input", "input_schema", "citations", "caller", "content", "source", "cache_control"];
// Of the rest, those that the provider's docs also allow to be null.
const NULLABLE = ["user_id", "effort"];
const plain = (name: string, value: unknown) =>
  name === "is_error" ? typeof value === "boolean" : typeof value === "string" || (value === null && NULLABLE.includes(name));
// A name that is new on the lists counts as a word or a text until it is named above.
const only = (value: Record<string, unknown>, names: readonly string[]) =>
  Object.keys(value).every((key) => names.includes(key) && (NESTED.includes(key) || plain(key, value[key])));
// An object that sits inside a request, a block or a tool may hold only the names the capture saw there.
const innerFine = (value: unknown, name: string, rules: Rules) =>
  value === undefined || value === null || (isRecord(value) && only(value, rules.inner[name]!));

function blocksProblem(value: unknown, rules: Rules, depth: number): RuleCode | null {
  if (value === undefined || typeof value === "string") return null;
  if (!Array.isArray(value) || depth > MAX_DEPTH) return "block";
  for (const block of value) {
    if (!isRecord(block) || typeof block.type !== "string" || !Object.hasOwn(rules.blocks, block.type)) return "block";
    if (!only(block, rules.blocks[block.type]!) || !innerFine(block.cache_control, "cache_control", rules)) return "block";
    if (Object.hasOwn(block, "source")) {
      const source = block.source;
      if (!isRecord(source) || typeof source.type !== "string" || !Object.hasOwn(rules.sources, source.type)) return "source";
      if (!only(source, rules.sources[source.type]!)) return "source";
      const inner = source.type === "content" ? blocksProblem(source.content, rules, depth + 1) : null;
      if (inner !== null) return inner;
    }
    const inner = block.type === "tool_result" ? blocksProblem(block.content, rules, depth + 1) : null;
    if (inner !== null) return inner;
  }
  return null;
}

function toolsProblem(value: unknown, rules: Rules): RuleCode | null {
  if (value === undefined) return null;
  if (!Array.isArray(value)) return "tool";
  const fine = value.every((tool) =>
    isRecord(tool) && only(tool, rules.toolFields) && innerFine(tool.cache_control, "cache_control", rules) &&
    (!Object.hasOwn(tool, "type") || rules.toolTypes.includes(tool.type as string)));
  return fine ? null : "tool";
}

export function checkRequest(req: Incoming, rules: Rules = RULES): Checked {
  const no = (code: RuleCode) => ({ ok: false, code }) as const;
  const endpoint = rules.endpoints.find((e) => e.path === req.path);
  if (req.method !== "POST" || endpoint === undefined || !rules.queries.includes(req.query)) return no("endpoint");

  const headers = new Headers();
  for (const [name, value] of req.headers) {
    if (!Object.hasOwn(rules.headers, name)) return no("header");
    if (rules.headers[name] === "pass") headers.set(name, value);
  }
  const betas = (req.headers.get("anthropic-beta") ?? "").split(",").map((b) => b.trim()).filter((b) => b !== "");
  if (!betas.every((b) => rules.betas.includes(b))) return no("beta");

  if (req.body.length > rules.maxBodyBytes) return no("body-size");
  let body: unknown;
  try {
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(req.body);
    if (NUMBER_KEY.test(text)) return no("json");
    body = JSON.parse(text);
    if (!isRecord(body) || hasRepeatedKey(text, body)) return no("json");
  } catch {
    return no("json");
  }
  const fields = body;
  if (!Object.keys(fields).every((name) => rules.bodyFields.includes(name)) || !Object.keys(rules.inner).every((name) => innerFine(fields[name], name, rules))) return no("field");
  if (fields.stream !== undefined && typeof fields.stream !== "boolean") return no("field");
  if (typeof body.model !== "string" || !Object.hasOwn(rules.models, body.model)) return no("model");
  const maxTokens = body.max_tokens === undefined && endpoint.kind === "count" ? 0 : body.max_tokens;
  if (!Number.isSafeInteger(maxTokens) || (maxTokens as number) < 0 || (maxTokens as number) > rules.maxTokens) return no("max-tokens");
  const tools = toolsProblem(body.tools, rules);
  if (tools !== null) return no(tools);
  if (!Array.isArray(body.messages)) return no("field");
  for (const message of body.messages) {
    if (!isRecord(message) || !only(message, rules.messageFields) || message.role === undefined || message.content === undefined) return no("field");
    const problem = blocksProblem(message.content, rules, 1);
    if (problem !== null) return no(problem);
  }
  const system = blocksProblem(body.system, rules, 1);
  if (system !== null) return no(system);
  return { ok: true, kind: endpoint.kind, model: body.model, maxTokens: maxTokens as number, headers };
}
