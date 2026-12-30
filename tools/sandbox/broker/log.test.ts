import { beforeEach, expect, test } from "bun:test";
import { Lease } from "./lease";
import { RunLog, type LeaseLine, type LogLine, type RequestLine } from "./log";

const RUN = "a".repeat(12), LATER = "b".repeat(12), AT = "2026-12-30T00:00:00.000Z";
const request = (line: Partial<RequestLine> = {}): RequestLine => ({ at: AT, run: RUN, path: "/v1/messages", model: "m", status: 200, code: "ok", bytes: 1, microUsd: 1, sent: true, requestId: null, ...line });
const open = (run = RUN): LeaseLine => ({ at: AT, run, lease: "open", reason: null, microUsd: 0 });
let journal: LogLine[], log: RunLog;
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
test("requests that cost nothing cannot push out the ones that do, and what is left out is counted and in the journal", () => {
  log.add(open());
  const free = [request({ sent: false, code: "busy" }), request({ path: "/v1/messages/count_tokens" }), request({ sent: false, path: "other", code: "endpoint" })];
  for (let i = 0; i < 4001; i++) for (const line of free) log.add(line);
  const costly = request({ microUsd: 7 }), end: LeaseLine = { ...open(), lease: "end", reason: "budget" };
  log.add(costly); log.add(end);
  const { left, lines } = log.ofLastRun();
  expect(left).toBe(3); expect(lines).toHaveLength(12_003); expect(lines.slice(-2)).toEqual([costly, end]); expect(journal).toHaveLength(12_006);
  // The next run has all the places again.
  log.add(open(LATER)); log.add({ ...free[0]!, run: LATER });
  expect(log.ofLastRun()).toMatchObject({ run: LATER, left: 0, lines: [{ lease: "open" }, { code: "busy" }] });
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
