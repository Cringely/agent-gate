// Reading JSON from outside. rawKeyCount, parsedKeyCount and hasRepeatedKey are copied from agent-harness-core,
// tools/pr-review/hub-config.ts at 69bccf89127916a7d2ab094b197104388307d6c0.
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// JSON.parse keeps the last of two duplicate keys without a word. Every string literal followed by
// a colon is a key in valid JSON, so the raw text holding more keys than the parsed tree means a
// duplicate collapsed somewhere. With the escapes gone, every quote left opens or closes a string, so
// splitting there puts what follows each string at the even positions after the first. One pattern for a
// whole string is not used, because its repeated group stops matching on a very long one.
function rawKeyCount(raw: string): number {
  return raw
    .replace(/\\./g, "")
    .split('"')
    .filter((part, i) => i > 0 && i % 2 === 0 && /^\s*:/.test(part)).length;
}

function parsedKeyCount(value: unknown): number {
  if (Array.isArray(value)) return value.reduce((sum: number, item) => sum + parsedKeyCount(item), 0);
  if (isRecord(value)) return Object.keys(value).reduce((sum, key) => sum + 1 + parsedKeyCount(value[key]), 0);
  return 0;
}

// Whether raw repeats a key inside one object, of which parsed, its JSON.parse result, kept only the last.
export function hasRepeatedKey(raw: string, parsed: unknown): boolean {
  return rawKeyCount(raw) !== parsedKeyCount(parsed);
}
