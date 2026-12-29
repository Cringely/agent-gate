import refused from "./refused.json";

const DEVICE = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i;

// A short list of allowed characters covers streams, wildcards, backslashes, short names and lookalikes at once.
export function pathProblem(path: string): "path-unsafe" | "path-refused" | null {
  const segments = path.split("/");
  if (path.length > 200 || !/^[A-Za-z0-9._\/-]+$/.test(path)) return "path-unsafe";
  if (segments.some((s) => s === "" || s.endsWith(".") || DEVICE.test(s))) return "path-unsafe";
  const lower = segments.map((s) => s.toLowerCase());
  const whole = lower.join("/");
  const named = lower.some((s) => refused.segments.includes(s) || refused.prefixes.some((p) => s.startsWith(p)) || refused.suffixes.some((x) => s.endsWith(x)));
  return named || refused.trees.some((t) => whole === t || whole.startsWith(`${t}/`)) ? "path-refused" : null;
}

// Control and format characters, line and paragraph separators, and everything Unicode says to ignore.
// Tab and line feed are the exceptions. A superset of the reviewer's UNSAFE_CHARS (tools/pr-review/types.ts).
const HIDDEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/gu;
export function stripHidden(text: string): string {
  return text.replace(HIDDEN, (c) => (c === "\t" || c === "\n" ? c : ""));
}
export function hasHiddenCharacter(line: string): boolean {
  return stripHidden(line) !== line;
}

export function* addedLines(diff: string): Generator<string> {
  const lines = diff.split("\n");
  for (let i = 0; i < lines.length; ) {
    const hunk = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(lines[i++]!);
    if (!hunk) continue;
    let removed = Number(hunk[1] ?? 1);
    let added = Number(hunk[2] ?? 1);
    while (removed + added > 0 && i < lines.length) {
      const line = lines[i++]!;
      if (line.startsWith("+")) { added--; yield line.slice(1); }
      else if (line.startsWith("-")) removed--;
      else if (!line.startsWith("\\")) { removed--; added--; } // Context counts on both sides. Skipping it loses count of a later hunk.
    }
  }
}

// Files and all their folders. Two spellings of one name are a clash.
export function caseClash(names: Iterable<string>): boolean {
  const spelled = new Map<string, string>();
  for (const name of names) {
    const parts = name.split("/");
    for (let i = 1; i <= parts.length; i++) {
      const prefix = parts.slice(0, i).join("/");
      const known = spelled.get(prefix.toLowerCase());
      if (known !== undefined && known !== prefix) return true;
      spelled.set(prefix.toLowerCase(), prefix);
    }
  }
  return false;
}
