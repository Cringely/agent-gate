import { beforeEach, expect, test } from "bun:test";
import { Lease } from "./lease";
import { RunLog, type JournalLine, type LeaseLine, type RequestLine } from "./log";

const RUN = "a".repeat(12), LATER = "b".repeat(12), AT = "2026-12-30T00:00:00.000Z";
const request = (line: Partial<RequestLine> = {}): RequestLine => ({ at: AT, run: RUN, path: "/v1/messages", model: "m", status: 200, code: "ok", bytes: 1, microUsd: 1, sent: true, requestId: null, ...line });
const open = (run = RUN): LeaseLine => ({ at: AT, run, lease: "open", reason: null, microUsd: 0 });
let journal: JournalLine[], log: RunLog;
beforeEach(() => { journal = []; log = new RunLog((line) => void journal.push(line)); });

test("before the first lease there is nothing to hand out", () => {
  log.add(request({ run: null, code: "lease-closed" }));
  expect(log.ofLastRun()).toEqual({ run: null, left: 0, lines: [] }); expect(journal).toHaveLength(1);
});
test("the lines of a run are kept in order, and a new lease takes their place", () => {
  const lines = [open(), request(), request({ code: "cut" }), { ...open(), lease: "end", reason: "runner" } as const];
  for (const line of lines) log.add(line);
  expect(log.ofLastRun()).toEqual({ run: RUN, left: 0, lines });
  log.add(open(LATER)); log.add(request({ code: "cut" })); log.add(request({ run: LATER }));
  expect(log.ofLastRun()).toEqual({ run: LATER, left: 0, lines: [open(LATER), request({ run: LATER })] });
  expect(journal).toHaveLength(7);
});
const flood = (line: RequestLine, count = 4001) => { for (let i = 0; i < count; i++) log.add(line); };
const requests = () => log.ofLastRun().lines.filter((line): line is RequestLine => !("lease" in line));
test("no number of requests that cost nothing pushes out one that does, also when they were sent", () => {
  log.add(open());
  const free = [request({ sent: false, microUsd: 0, code: "busy" }), request({ microUsd: 0, status: 400, code: "upstream" }), request({ path: "/v1/messages/count_tokens", microUsd: 0 }), request({ sent: false, microUsd: 0, path: "other", code: "endpoint" })];
  for (const line of free) flood(line);
  const costly = request({ microUsd: 5_000_000 }), end: LeaseLine = { ...open(), lease: "end", reason: "budget" };
  log.add(costly); log.add(end);
  const { left, lines } = log.ofLastRun();
  expect(left).toBe(4); expect(lines).toHaveLength(16_003); expect(lines.slice(-2)).toEqual([costly, end]);
  // The next run has all the places again.
  log.add(open(LATER)); log.add({ ...free[0]!, run: LATER });
  expect(log.ofLastRun()).toMatchObject({ run: LATER, left: 0, lines: [{ lease: "open" }, { code: "busy" }] });
});
test("of more paid requests than there are places the dearest stay, in the order they came", () => {
  log.add(open()); log.add(request({ microUsd: 9, bytes: 1 })); flood(request({ microUsd: 2 }), 3999);
  log.add(request({ microUsd: 7, bytes: 2 })); log.add(request({ microUsd: 1, bytes: 3 })); log.add(request({ microUsd: 8, bytes: 4 }));
  const kept = requests();
  expect(kept).toHaveLength(4000); expect(kept.filter((line) => line.microUsd !== 2).map((line) => line.bytes)).toEqual([1, 2, 4]); expect(log.ofLastRun().left).toBe(3);
});
test("lines that were not sent stop filling the journal, which gets their number instead", () => {
  const busy = request({ sent: false, microUsd: 0, code: "busy" }), end: LeaseLine = { ...open(), lease: "end", reason: "runner" };
  log.add(open()); flood(busy, 4010); flood(request(), 4010); log.add(end);
  expect(journal).toHaveLength(1 + 4000 + 4010 + 2); expect(journal.slice(-2)).toEqual([end, { at: AT, run: RUN, leftOut: 10 }]);
  // The worker goes on after the end, and the next lease is the last chance to say so.
  flood(busy, 5); log.add(open(LATER)); log.add(open("c".repeat(12)));
  expect(journal.slice(-3)).toEqual([{ at: AT, run: RUN, leftOut: 5 }, open(LATER), open("c".repeat(12))]);
});
test("the kinds of what was not sent share the places in the journal, and a new lease has them all again", () => {
  const kinds = ["other", "/v1/messages", "/v1/messages/count_tokens"].map((path) => request({ sent: false, microUsd: 0, code: "busy", path }));
  log.add(open()); for (const kind of kinds) flood(kind, 3000);
  const paid = request({ microUsd: 7 }); log.add(paid); log.add({ ...open(), lease: "end", reason: "runner" });
  expect(journal).toHaveLength(1 + 4000 + 3); expect(journal.at(-3)).toEqual(paid); expect(journal.at(-1)).toEqual({ at: AT, run: RUN, leftOut: 5000 });
  expect(requests()).toHaveLength(9001); expect(log.ofLastRun().left).toBe(0);
  log.add(open(LATER)); log.add({ ...kinds[0]!, run: LATER });
  expect(journal.at(-1)).toMatchObject({ run: LATER, code: "busy" });
});
test("before the first lease the same limit holds for the journal", () => {
  flood(request({ run: null, sent: false, microUsd: 0, code: "lease-closed" }), 4010); log.add(open());
  expect(journal).toHaveLength(4002); expect(journal.at(-2)).toEqual({ at: AT, run: null, leftOut: 10 }); expect(log.ofLastRun().lines).toEqual([open()]);
});

const ARGS = { run: RUN, minutes: 60, budgetUsd: 1, maxInFlight: 2, maxFailures: 1 };
const said: Omit<LeaseLine, "at">[] = [];
function leased(): { lease: Lease; clock: { t: number }; ends: () => unknown[] } {
  const clock = { t: 0 };
  said.length = 0;
  const lease = new Lease(() => clock.t, (line) => void said.push(line));
  lease.open(ARGS);
  expect(said).toEqual([{ run: RUN, lease: "open", reason: null, microUsd: 0 }]);
  return { lease, clock, ends: () => said.slice(1).map(({ run, lease, ...line }) => { expect([run, lease]).toEqual([RUN, "end"]); return line; }) };
}
const admit = (lease: Lease) => { const ticket = lease.admit("messages", 5); if (typeof ticket === "string") throw new Error(ticket); return ticket; };
test.each<[string, (l: ReturnType<typeof leased>) => void, number]>([
  ["runner", ({ lease }) => lease.close(), 0], ["deadline", ({ lease, clock }) => { clock.t = 60 * 60_000; lease.tick(); }, 0], ["failures", ({ lease }) => lease.refused(), 0],
  ["budget", ({ lease }) => lease.settle(admit(lease), 1_000_000.4, true), 1_000_000], ["server-tool", ({ lease }) => lease.settle(admit(lease), 3, true, true), 3],
])("the end of a lease by %s is one line with what was spent by then", (reason, end, microUsd) => {
  const l = leased();
  end(l); l.lease.close(); l.lease.tick();
  expect(l.ends()).toEqual([{ reason, microUsd }]);
});
test("a provider's tool that shows only after the end gets a second line, and no third", () => {
  const l = leased(), late = [admit(l.lease), admit(l.lease)];
  l.lease.close();
  for (const ticket of late) l.lease.settle(ticket, 4, true, true);
  expect(l.ends()).toEqual([{ reason: "runner", microUsd: 0 }, { reason: "server-tool", microUsd: 4 }]);
});
test("a second open that is refused leaves no line", () => {
  const { lease, ends } = leased();
  expect(() => lease.open({ ...ARGS, run: LATER })).toThrow("already-open");
  expect(ends()).toEqual([]);
});
test("a spend over the largest whole number is written as that number, which the runner takes", () => {
  // The first ends the lease by its budget, and the second shows a provider's tool after that.
  const l = leased(), [first, second] = [admit(l.lease), admit(l.lease)];
  l.lease.settle(first, NaN, true); l.lease.settle(second, NaN, true, true);
  expect(l.ends()).toEqual(["budget", "server-tool"].map((reason) => ({ reason, microUsd: Number.MAX_SAFE_INTEGER })));
});
test("a running request is cut also when the end cannot be written down", () => {
  const lease = new Lease(() => 0, ({ lease }) => { if (lease === "end") throw new Error("no journal"); });
  lease.open(ARGS);
  const ticket = admit(lease);
  expect(() => lease.close()).toThrow("no journal");
  expect(ticket.signal.aborted).toBe(true); expect(lease.status().state).toBe("closed");
});
