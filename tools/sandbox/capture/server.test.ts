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
