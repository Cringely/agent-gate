import { expect, test } from "bun:test";
import { hasRepeatedKey, hasShape, isRecord, parseStrict } from "./json";

const repeated = (raw: string) => hasRepeatedKey(raw, JSON.parse(raw));

test("a key repeated at the top level is found", () => {
  expect(repeated('{"model":"a","model":"b"}')).toBe(true);
});

test("a key repeated in a nested object is found", () => {
  expect(repeated('{"messages":[{"role":"user","role":"assistant"}]}')).toBe(true);
});

test("a document that repeats no key inside one object passes", () => {
  // The same name in sibling objects, and strings that hold quotes, colons and backslashes.
  const quote = String.fromCharCode(34);
  const backslash = String.fromCharCode(92);
  const clean = { a: `x${quote}:`, b: { a: 1 }, c: ["a:", { a: 2 }, { a: backslash }], d: `${quote}a${quote}: 1` };
  expect(repeated(JSON.stringify(clean, null, 2))).toBe(false);
});

test("only a plain object is a record", () => {
  expect(isRecord({})).toBe(true);
  for (const value of [null, [], "text", 1, undefined]) expect(isRecord(value)).toBe(false);
});

const bytes = (text: string) => new TextEncoder().encode(text);
test("parseStrict reads one JSON document and throws on a repeated key, a byte-order mark and bytes that are not UTF-8", () => {
  expect(parseStrict(bytes(' {"a": [1]} '))).toEqual({ a: [1] });
  for (const bad of [bytes('{"a":1,"a":2}'), bytes(`${String.fromCharCode(0xfeff)}{}`), Uint8Array.of(0x22, 0xff, 0x22), bytes(""), bytes("{} {}")]) expect(() => parseStrict(bad)).toThrow();
});

test("hasShape wants exactly the named keys, each passing its own test", () => {
  const isOne = (value: unknown) => value === 1, shape = { a: isOne, b: isOne };
  expect(hasShape({ b: 1, a: 1 }, shape)).toBe(true);
  for (const value of [{ a: 1 }, { a: 1, b: 1, c: 1 }, { a: 1, c: 1 }, { a: 1, b: 2 }, [1, 1], null]) expect(hasShape(value, shape)).toBe(false);
  // A key that only the prototype has is a missing key.
  expect(hasShape({}, { toString: () => true })).toBe(false);
  expect(hasShape(Object.assign(Object.create({ b: 1 }), { a: 1, c: 1 }), shape)).toBe(false);
});
