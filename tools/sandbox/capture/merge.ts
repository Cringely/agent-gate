// Merges the shapes of several runs into the one that is committed. That one is made no other way, by rule.
//   bun capture/merge.ts <term list> <shape.json>...
// A run can carry a name of the operator's into a header, a model id or a type string, so every string must
// be printable ASCII and is held against the operator's term list. Whatever goes wrong, stdout stays empty and no
// message quotes the list, a path or a shape.
import { readFileSync } from "node:fs";
import { containsTerm, loadTerms, searched } from "../guard";
import { isRecord } from "../json";
import type { Shape } from "./server";

type Names = string[] | Record<string, string[]>;

// What each field holds, in the order the server prints them.
const FIELDS: Record<keyof Shape, "names" | "names by key"> = {
  endpoints: "names", headers: "names", betas: "names", bodyFields: "names", inner: "names by key", messageFields: "names",
  toolTypes: "names", toolFields: "names", blocks: "names by key", sources: "names by key", models: "names",
};

const isNames = (value: unknown): value is string[] => Array.isArray(value) && value.every((name) => typeof name === "string");
const isNamesByKey = (value: unknown): value is Record<string, string[]> => isRecord(value) && Object.values(value).every(isNames);

// A field more or less means another version of the server wrote it, and merging would lose what only one version records.
function isShape(value: unknown): value is Shape {
  return isRecord(value) && Object.keys(value).length === Object.keys(FIELDS).length &&
    Object.entries(FIELDS).every(([field, kind]) => (kind === "names" ? isNames : isNamesByKey)(value[field]));
}

const union = (lists: string[][]) => [...new Set(lists.flat())].sort();

function mergeField(values: Names[]): Names {
  if (values.every(isNames)) return union(values);
  const entries = values.flatMap((value) => Object.entries(value) as [string, string[]][]);
  return Object.fromEntries(union([entries.map(([key]) => key)]).map((key) => [key, union(entries.filter(([k]) => k === key).map(([, names]) => names))]));
}

const stringsIn = (value: Names): string[] => (isNames(value) ? value : Object.entries(value).flat(2));

function fail(message: string, code = 1): never {
  console.error(`merge.ts: ${message}`);
  process.exit(code);
}

function shapeAt(path: string, position: number): Shape {
  let value: unknown;
  try {
    // Read strictly. A lenient read would turn a letter in another encoding into a replacement character, and the
    // shape would no longer say what the server wrote.
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(path)));
  } catch {
    fail(`shape ${position} cannot be read as JSON in UTF-8`);
  }
  return isShape(value) ? value : fail(`shape ${position} is not what the capture server prints`);
}

const [list, ...paths] = process.argv.slice(2);
if (list === undefined || paths.length === 0) fail("usage: merge.ts <term list> <shape.json>...", 2);
const loaded = loadTerms(list);
if (!loaded.ok) fail(loaded.reason);

const shapes = paths.map((path, i) => shapeAt(path, i + 1));
const merged = (Object.keys(FIELDS) as (keyof Shape)[]).map((field): [string, Names] => [field, mergeField(shapes.map((shape) => shape[field]))]);
const strings = merged.flatMap(([field, value]) => [field, ...stringsIn(value)]);
// No name that the client sends needs anything else. searched() below reads wide letters and hidden characters, but not a letter
// of another alphabet that looks the same.
const odd = strings.filter((text) => !/^[ -~]*$/.test(text));
if (odd.length > 0) fail(`${odd.length} string(s) of the merged shape are not printable ASCII`);
const terms = loaded.terms.flatMap(searched);
const hits = strings.filter((text) => searched(text).some((form) => terms.some((term) => containsTerm(form, term))));
if (hits.length > 0) fail(`${hits.length} string(s) of the merged shape hold a listed term`);
process.stdout.write(`${JSON.stringify(Object.fromEntries(merged), null, 2)}\n`);
