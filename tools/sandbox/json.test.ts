import { expect, test } from "bun:test";
import { hasRepeatedKey, isRecord } from "./json";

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
