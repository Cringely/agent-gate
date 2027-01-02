// One run's permission to use the model. Kept in memory only, so a restart leaves it closed.
import { isRecord } from "../json";
import type { LeaseLine } from "./log";
import type { Kind } from "./rules";

export type CloseReason = "never-opened" | "runner" | "deadline" | "budget" | "failures" | "server-tool";
export interface OpenArgs { run: string; minutes: number; budgetUsd: number; maxInFlight: number; maxFailures: number }
export interface LeaseStatus { state: "closed" | "open"; run: string | null; reason: CloseReason | null; cutOff: boolean; succeeded: number; refused: number; errors: number; spentMicroUsd: number; minutesLeft: number }
export interface Ticket { readonly run: string; readonly kind: Kind; readonly held: number; readonly signal: AbortSignal }
export class LeaseError extends Error { constructor(readonly code: "already-open" | "bad-request") { super(code); } }

const whole = (value: unknown, max: number): value is number => Number.isSafeInteger(value) && (value as number) >= 1 && (value as number) <= max;

// The gateway's own ceiling, whatever the runner sends.
export function parseOpen(value: unknown): OpenArgs {
  if (!isRecord(value) || Object.keys(value).length !== 5) throw new LeaseError("bad-request");
  const { run, minutes, budgetUsd, maxInFlight, maxFailures } = value;
  if (typeof run !== "string" || !/^[0-9a-f]{12}$/.test(run)) throw new LeaseError("bad-request");
  if (typeof budgetUsd !== "number" || !(budgetUsd > 0 && budgetUsd <= 100)) throw new LeaseError("bad-request");
  if (!whole(minutes, 1440) || !whole(maxInFlight, 16) || !whole(maxFailures, 100)) throw new LeaseError("bad-request");
  return { run, minutes, budgetUsd, maxInFlight, maxFailures };
}

type Open = OpenArgs & { deadline: number; abort: AbortController };
type Last = Omit<LeaseStatus, "state" | "minutesLeft">;
const EMPTY: Last = { run: null, reason: "never-opened", cutOff: false, succeeded: 0, refused: 0, errors: 0, spentMicroUsd: 0 };
// Every comparison with NaN is false and a negative cost would give budget back, so either would lift the budget.
export const cost = (microUsd: number) => (Number.isFinite(microUsd) && microUsd >= 0 ? microUsd : Number.MAX_SAFE_INTEGER);

export class Lease {
  #open: Open | null = null;
  #last: Last = { ...EMPTY };
  // Tickets of this lease that have not ended. Kept after the close, so that a late answer still counts. Two counters
  // and a check of the run id were rejected: a ticket settled twice, or one from an earlier lease with the same run id,
  // would take the counters below zero and so widen the budget.
  #running = new Set<Ticket>();
  #streak = 0;
  // Requests that the client left before the provider's input count came. They are charged by a guess, so only their number limits how
  // far the guesses can be off together. A request that works does not set it back.
  #left = 0;
  constructor(private readonly now: () => number = () => performance.now(), private readonly note: (line: Omit<LeaseLine, "at">) => void = () => {}) {}

  open(args: OpenArgs): LeaseStatus {
    this.tick();
    if (this.#open) throw new LeaseError("already-open");
    this.#open = { ...args, deadline: this.now() + args.minutes * 60_000, abort: new AbortController() };
    this.#last = { ...EMPTY, run: args.run, reason: null };
    this.#running = new Set();
    this.#streak = 0;
    this.#left = 0;
    this.#say("open");
    return this.status();
  }

  close(): LeaseStatus {
    this.tick();
    if (this.#open) this.#end("runner");
    return this.status();
  }

  turnedAway(): boolean {
    this.tick();
    if (this.#open) return false;
    this.#last.cutOff = true;
    return true;
  }

  // What running requests could still cost counts as spent. Checking only what is already spent was rejected,
  // because several large requests at once could then each pass the budget. Refusing a request whose own worst
  // case does not fit was rejected too: the estimate is far above the usual price, so good runs would end early.
  admit(kind: Kind, worstMicroUsd: number): Ticket | "lease-closed" | "busy" {
    if (this.turnedAway()) return "lease-closed";
    const open = this.#open!;
    let committed = this.#last.spentMicroUsd;
    for (const { held } of this.#running) committed += held;
    if (this.#running.size >= open.maxInFlight || committed >= open.budgetUsd * 1_000_000) return "busy";
    const ticket: Ticket = { run: open.run, kind, held: cost(worstMicroUsd), signal: open.abort.signal };
    this.#running.add(ticket);
    return ticket;
  }

  settle(ticket: Ticket, microUsd: number, ok: boolean, serverTool = false, left = false): void {
    this.tick();
    if (!this.#running.delete(ticket)) return;
    this.#last.spentMicroUsd += cost(microUsd);
    if (this.#open) {
      if (ok) {
        // Not for a count of tokens. It is free, so a worker could clear its failures with one after each.
        if (ticket.kind === "messages") {
          this.#streak = 0;
          this.#last.succeeded++;
        }
      } else {
        this.#last.errors++;
        if (left && ticket.kind === "messages") this.#left++;
        this.#failed();
      }
      if (this.#open && this.#last.spentMicroUsd >= this.#open.budgetUsd * 1_000_000) this.#end("budget");
    }
    // Last, so that no other reason hides it. A lease that has ended by then gets a second line with this reason.
    if (serverTool && this.#open) this.#end("server-tool");
    else if (serverTool && this.#last.reason !== "server-tool") {
      this.#last.reason = "server-tool";
      this.#say("end");
    }
  }

  refused(): void {
    this.tick();
    if (!this.#open) return;
    this.#last.refused++;
    this.#failed();
  }

  tick(): void {
    if (this.#open && this.now() >= this.#open.deadline) this.#end("deadline");
  }

  status(): LeaseStatus {
    this.tick();
    const minutesLeft = this.#open ? Math.max(0, Math.ceil((this.#open.deadline - this.now()) / 60_000)) : 0;
    return { state: this.#open ? "open" : "closed", ...this.#last, minutesLeft };
  }

  #failed(): void {
    if (this.#open && Math.max(++this.#streak, this.#left) >= this.#open.maxFailures) this.#end("failures");
  }

  #end(reason: CloseReason): void {
    const { abort } = this.#open!;
    if (this.#running.size > 0) this.#last.cutOff = true;
    this.#last.reason = reason;
    this.#open = null;
    // Before the abort, which settles the running requests. Their lines come after this one, and so does what they cost.
    try { this.#say("end"); } finally { abort.abort(); }
  }

  #say(lease: LeaseLine["lease"]): void {
    this.note({ run: this.#last.run!, lease, reason: this.#last.reason, microUsd: Math.min(Math.round(this.#last.spentMicroUsd), Number.MAX_SAFE_INTEGER) });
  }
}
