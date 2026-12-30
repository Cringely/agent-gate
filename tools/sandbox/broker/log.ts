// What the broker writes down about a run: one line for each request, and one for each open and end of a lease. Every line goes to
// the journal. The lines of the last run are also kept here, for the runner to fetch, because its key cannot read the journal. No line
// holds a body, a header's value but the provider's request id, or the credential.
import type { CloseReason } from "./lease";

export interface RequestLine { at: string; run: string | null; path: string; model: string | null; status: number; code: string; bytes: number; microUsd: number; sent: boolean; requestId: string | null }
export interface LeaseLine { at: string; run: string; lease: "open" | "end"; reason: CloseReason | null; microUsd: number }
export type LogLine = RequestLine | LeaseLine;
export interface RunLines { run: string | null; left: number; lines: LogLine[] }

// Of each kind of request. A worker can send any number that cost nothing, and with one limit for all of them it could keep
// the ones that count out of the list.
const MAX_OF_A_KIND = 4000;

export class RunLog {
  #run: string | null = null;
  #left = 0;
  #lines: LogLine[] = [];
  readonly #count = new Map<string, number>();
  constructor(private readonly journal: (line: LogLine) => void) {}

  add(line: LogLine): void {
    this.journal(line);
    if ("lease" in line && line.lease === "open") {
      this.#run = line.run; this.#left = 0; this.#lines = []; this.#count.clear();
    }
    // An answer to a request of an earlier lease can come late.
    if (line.run === null || line.run !== this.#run) return;
    if ("lease" in line) return void this.#lines.push(line);
    const kind = `${line.sent} ${line.path}`, seen = this.#count.get(kind) ?? 0;
    this.#count.set(kind, seen + 1);
    if (seen < MAX_OF_A_KIND) this.#lines.push(line); else this.#left++;
  }

  // left is how many lines had no place here. They went to the journal only.
  ofLastRun(): RunLines {
    return { run: this.#run, left: this.#left, lines: this.#lines };
  }
}
