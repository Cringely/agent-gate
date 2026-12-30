// What the broker writes down about a run: one line for each request, and one for each open and end of a lease. They go to the
// journal. Those of the last run are also kept here, for the runner to fetch, because its key cannot read the journal. No line
// holds a body or the credential, and of the headers only the provider's number for a request, in the one form that it has.
import type { CloseReason } from "./lease";
import { RULE_CODES } from "./rules";

export const LINE_CODES = [...RULE_CODES, "lease-closed", "busy", "slow-body", "ok", "cut", "upstream", "redirect"] as const;
export const REQUEST_ID = /^req_[A-Za-z0-9]{1,60}$/;
export interface RequestLine { at: string; run: string | null; path: string; model: string | null; status: number; code: (typeof LINE_CODES)[number]; bytes: number; microUsd: number; sent: boolean; requestId: string | null }
export interface LeaseLine { at: string; run: string; lease: "open" | "end"; reason: CloseReason | null; microUsd: number }
export type LogLine = RequestLine | LeaseLine;
export interface RunLines { run: string | null; left: number; lines: LogLine[] }
// Only in the journal: how many lines of requests that were not sent it did not get since the last line like this.
export type JournalLine = LogLine | { at: string; run: string | null; leftOut: number };

// Of each kind of request. A kind goes by what was charged too, because a worker can send any number that cost nothing, and they
// must not take the places of the ones that did. When the places of the paid ones are taken, the dearest stay.
const MAX_OF_A_KIND = 4000;
// Of all requests in one lease that were not sent. One limit for them together, because journald drops lines over 10,000 in 30 seconds.
const MAX_NOT_SENT = 4000;

export class RunLog {
  #run: string | null = null;
  #left = 0;
  #notSent = 0;
  #leftOut = 0;
  #seen = 0;
  // Each with its number, because the lines of all kinds come out in the order they came in.
  #leases: { n: number; line: LogLine }[] = [];
  readonly #kinds = new Map<string, { n: number; line: RequestLine }[]>();
  constructor(private readonly journal: (line: JournalLine) => void) {}

  add(line: LogLine): void {
    const n = this.#seen++;
    if ("lease" in line) {
      if (line.lease === "open") {
        this.#sayLeftOut(line.at);
        this.#run = line.run; this.#left = 0; this.#notSent = 0; this.#leases = []; this.#kinds.clear();
      }
      this.journal(line);
      this.#leases.push({ n, line });
      if (line.lease === "end") this.#sayLeftOut(line.at);
      return;
    }
    // No request can be of an earlier run, because its end settles them all. Should one come all the same, only the journal gets it.
    if (line.run !== this.#run) return this.journal(line);
    const kind = `${line.sent} ${line.path} ${line.microUsd > 0}`, kept = this.#kinds.get(kind) ?? [], isFull = kept.length >= MAX_OF_A_KIND;
    this.#kinds.set(kind, kept);
    // What was turned away costs nothing, so a worker could fill the journal with it until the lines that count are dropped.
    if (!line.sent && ++this.#notSent > MAX_NOT_SENT) this.#leftOut++; else this.journal(line);
    if (!isFull) return void kept.push({ n, line });
    this.#left++;
    const cheapest = kept.reduce((least, entry, i) => (entry.line.microUsd < kept[least]!.line.microUsd ? i : least), 0);
    if (line.microUsd > kept[cheapest]!.line.microUsd) kept[cheapest] = { n, line };
  }

  // left is how many lines had no place here.
  ofLastRun(): RunLines {
    if (this.#run === null) return { run: null, left: 0, lines: [] };
    const all = [...this.#leases, ...[...this.#kinds.values()].flat()].sort((a, b) => a.n - b.n);
    return { run: this.#run, left: this.#left, lines: all.map(({ line }) => line) };
  }

  #sayLeftOut(at: string): void {
    if (this.#leftOut > 0) this.journal({ at, run: this.#run, leftOut: this.#leftOut });
    this.#leftOut = 0;
  }
}
