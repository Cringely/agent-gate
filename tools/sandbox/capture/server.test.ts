import { expect, test } from "bun:test";
import { shapeOf, type Recorded } from "./server";

const request = (body: object, headers: Record<string, string> = {}): Recorded => ({
  method: "POST", path: "/v1/messages", query: "?beta=true",
  headers: { "anthropic-beta": "one-2025-01-01, two-2025-01-01", authorization: "planted-value", ...headers }, body,
});

test("the shape holds names and never a value", () => {
  const shape = shapeOf([request({
    model: "m", max_tokens: 5, system: "planted-value", thinking: { type: "planted-value" },
    messages: [{ role: "user", content: [{ type: "text", text: "planted-value", cache_control: { ttl: "planted-value" } }, { type: "image", source: { type: "url", url: "planted-value" } }] }],
    tools: [{ name: "planted-value", input_schema: {} }, { type: "web_search_20250305", name: "w" }],
  })]);
  expect(shape.betas).toEqual(["one-2025-01-01", "two-2025-01-01"]);
  expect(shape.headers).toContain("authorization");
  expect(shape.toolTypes).toEqual(["(none)", "web_search_20250305"]);
  expect(shape.blocks.text).toEqual(["cache_control", "text", "type"]);
  expect(shape.sources.url).toEqual(["type", "url"]);
  expect(shape.inner).toEqual({ cache_control: ["ttl"], thinking: ["type"] });
  expect(JSON.stringify(shape)).not.toContain("planted-value");
});

test("a tool's own input is not read as request structure", () => {
  const shape = shapeOf([request({ model: "m", messages: [{ role: "assistant", content: [{ type: "tool_use", id: "t", name: "n", input: { type: "url", source: { type: "file" } } }] }] })]);
  expect(Object.keys(shape.sources)).toEqual([]);
  expect(Object.keys(shape.blocks)).toEqual(["tool_use"]);
});

test("a name is found in every place a request can hold one", () => {
  const cache_control = { type: "ephemeral" };
  const shape = shapeOf([request({
    model: "m", cache_control: { in_body: 1 }, output_config: { effort: "e" }, tool_choice: { name: "n" }, metadata: { user_id: "u" },
    system: [{ type: "in_system", cache_control }],
    messages: [{ role: "user", in_message: 1, content: [
      { type: "tool_result", content: [{ type: "in_result" }] },
      { type: "document", source: { type: "content", content: [{ type: "in_source" }] } },
    ] }],
    tools: [{ name: "n", in_tool: 1, cache_control: { on_tool: 1 } }],
  })]);
  expect(shape.bodyFields).toEqual(["cache_control", "messages", "metadata", "model", "output_config", "system", "tool_choice", "tools"]);
  expect(shape.messageFields).toEqual(["content", "in_message", "role"]);
  expect(shape.toolFields).toEqual(["cache_control", "in_tool", "name"]);
  expect(Object.keys(shape.blocks)).toEqual(["document", "in_result", "in_source", "in_system", "tool_result"]);
  expect(shape.inner).toEqual({ cache_control: ["in_body", "on_tool", "type"], metadata: ["user_id"], output_config: ["effort"], tool_choice: ["name"] });
});
