import { expect, test } from "bun:test";
import { Lease, parseOpen, type Ticket } from "./lease";

const ARGS = { run: "a".repeat(12), minutes: 60, budgetUsd: 1, maxInFlight: 2, maxFailures: 3 };
const make = () => { const clock = { t: 0 }; const lease = new Lease(() => clock.t); return { clock, lease }; };
const ticket = (l: Lease, worst = 0): Ticket => { const t = l.admit("messages", worst); if (typeof t === "string") throw new Error(t); return t; };

test("a new lease is closed and admits nothing", () => {
  const { lease } = make();
  expect(lease.status()).toMatchObject({ state: "closed", reason: "never-opened", run: null });
  expect(lease.admit("messages", 0)).toBe("lease-closed");
});
test("a second open is refused and changes nothing", () => {
  const { lease } = make(); lease.open(ARGS); lease.settle(ticket(lease), 5, true);
  expect(() => lease.open({ ...ARGS, run: "b".repeat(12) })).toThrow("already-open");
  expect(lease.status()).toMatchObject({ run: ARGS.run, succeeded: 1 });
});
test("the deadline closes it and cuts a running request", () => {
  const { clock, lease } = make(); lease.open(ARGS); const t = ticket(lease);
  clock.t = 60 * 60_000 - 1; lease.tick(); expect(lease.status().state).toBe("open");
  clock.t = 60 * 60_000; lease.tick();
  expect(lease.status()).toMatchObject({ state: "closed", reason: "deadline", cutOff: true });
  expect(t.signal.aborted).toBe(true);
});
test("the deadline holds even when nothing calls tick", () => {
  const { clock, lease } = make(); lease.open(ARGS); clock.t = 60 * 60_000;
  expect(lease.admit("messages", 0)).toBe("lease-closed");
});
test("an idle lease that runs out was not cut off", () => {
  const { clock, lease } = make(); lease.open(ARGS); lease.settle(ticket(lease), 5, true);
  clock.t = 60 * 60_000; lease.tick();
  expect(lease.status()).toMatchObject({ reason: "deadline", cutOff: false, succeeded: 1 });
});
test("reaching the budget closes it", () => {
  const { lease } = make(); lease.open(ARGS);
  lease.settle(ticket(lease), 999_999, true); expect(lease.status().state).toBe("open");
  lease.settle(ticket(lease), 1, true); expect(lease.status()).toMatchObject({ state: "closed", reason: "budget", spentMicroUsd: 1_000_000 });
});
test("a second request waits while the first could still use up the budget", () => {
  const { lease } = make(); lease.open(ARGS); const first = ticket(lease, 2_000_000);
  expect(lease.admit("messages", 1)).toBe("busy");
  lease.settle(first, 10, true); expect(typeof lease.admit("messages", 1)).toBe("object");
});
test("what is spent and what is held count together against the budget", () => {
  const { lease } = make(); lease.open(ARGS); lease.settle(ticket(lease), 900_000, true); ticket(lease, 200_000);
  expect(lease.admit("messages", 1)).toBe("busy");
});
test("failures in a row close it, and a success starts the count again", () => {
  const { lease } = make(); lease.open(ARGS);
  lease.refused(); lease.refused(); lease.settle(ticket(lease), 1, true); lease.refused(); lease.settle(ticket(lease), 0, false);
  expect(lease.status().state).toBe("open");
  lease.refused(); expect(lease.status()).toMatchObject({ state: "closed", reason: "failures", refused: 4, errors: 1 });
});
test("too many at once is busy, not a failure", () => {
  const { lease } = make(); lease.open(ARGS); ticket(lease); ticket(lease);
  expect(lease.admit("messages", 0)).toBe("busy"); expect(lease.status()).toMatchObject({ refused: 0, errors: 0 });
});
test("counting tokens is not a model call", () => {
  const { lease } = make(); lease.open(ARGS); const t = lease.admit("count", 0); if (typeof t === "string") throw new Error(t);
  lease.settle(t, 0, true); expect(lease.status().succeeded).toBe(0);
});
test("counting tokens does not set the failures back to zero, and a count that fails still adds one", () => {
  const { lease } = make(); lease.open(ARGS);
  const count = (ok: boolean) => { const t = lease.admit("count", 0); if (typeof t === "string") throw new Error(t); lease.settle(t, 0, ok); };
  lease.refused(); count(true); lease.settle(ticket(lease), 0, false); count(true);
  expect(lease.status().state).toBe("open");
  count(false); expect(lease.status()).toMatchObject({ state: "closed", reason: "failures", refused: 1, errors: 2 });
});
test("model requests that the client left unseen end the lease at the limit, whatever works in between", () => {
  const { lease } = make(); lease.open(ARGS);
  const leave = () => lease.settle(ticket(lease), 1, false, false, true), works = () => lease.settle(ticket(lease), 1, true);
  leave(); works(); leave(); works(); works();
  expect(lease.status()).toMatchObject({ state: "open", errors: 2, succeeded: 3 });
  leave(); expect(lease.status()).toMatchObject({ state: "closed", reason: "failures", errors: 3 });
  lease.open(ARGS); leave(); expect(lease.status().state).toBe("open");
});
test("a count of tokens that the client left is no such request, because it is free", () => {
  const { lease } = make(); lease.open(ARGS);
  for (let i = 0; i < 4; i++) {
    const t = lease.admit("count", 0); if (typeof t === "string") throw new Error(t);
    lease.settle(t, 0, false, false, true); lease.settle(ticket(lease), 1, true);
  }
  expect(lease.status()).toMatchObject({ state: "open", errors: 4 });
});
test("close ends it, and a second close keeps the first reason", () => {
  const { lease } = make(); lease.open({ ...ARGS, maxFailures: 1 }); lease.refused();
  expect(lease.close()).toMatchObject({ state: "closed", reason: "failures", run: ARGS.run });
  lease.open(ARGS); expect(lease.close()).toMatchObject({ state: "closed", reason: "runner" });
});
test("a provider tool is the reason, whatever else closed the lease", () => {
  const { lease } = make(); lease.open(ARGS); lease.settle(ticket(lease), 5_000_000, true, true);
  expect(lease.status()).toMatchObject({ state: "closed", reason: "server-tool" });
  lease.open(ARGS); const late = ticket(lease); lease.close(); lease.settle(late, 1, true, true);
  expect(lease.status().reason).toBe("server-tool");
});
test("a late answer from an earlier run does not touch the next one", () => {
  const { lease } = make(); lease.open(ARGS); const old = ticket(lease); lease.close();
  lease.open({ ...ARGS, run: "b".repeat(12) }); lease.settle(old, 5_000_000, true, true);
  expect(lease.status()).toMatchObject({ state: "open", spentMicroUsd: 0, succeeded: 0 });
});
test.each([["a short run id", { run: "abc" }], ["no minutes", { minutes: 0 }], ["over a day", { minutes: 1441 }], ["no budget", { budgetUsd: 0 }], ["a huge budget", { budgetUsd: 101 }], ["an extra key", { extra: 1 }]])(
  "%s is refused", (_n, patch) => expect(() => parseOpen({ ...ARGS, ...patch })).toThrow("bad-request"));

test("open answers with the whole status, and a request turned away by a closed lease is noted", () => {
  const { lease } = make();
  expect(lease.open(ARGS)).toEqual({ state: "open", run: ARGS.run, reason: null, cutOff: false, succeeded: 0, refused: 0, errors: 0, spentMicroUsd: 0, minutesLeft: 60 });
  expect(lease.turnedAway()).toBe(false);
  expect(lease.close()).toMatchObject({ cutOff: false, minutesLeft: 0 });
  lease.refused();
  expect(lease.turnedAway()).toBe(true);
  expect(lease.status()).toMatchObject({ reason: "runner", cutOff: true, refused: 0 });
  expect(lease.open(ARGS)).toMatchObject({ state: "open", cutOff: false });
});
test("closing a lease that was never opened changes nothing", () => {
  expect(make().lease.close()).toMatchObject({ state: "closed", run: null, reason: "never-opened", cutOff: false });
});
test.each<[string, (l: Lease) => void]>([
  ["runner", (l) => l.close()],
  ["budget", (l) => l.settle(ticket(l), 1_000_000, true)],
  ["failures", (l) => { l.refused(); l.refused(); l.refused(); }],
  ["server-tool", (l) => l.settle(ticket(l), 0, true, true)],
])("a close for %s cuts a running request, and what that request cost still counts", (reason, end) => {
  const { lease } = make(); lease.open(ARGS); const running = ticket(lease);
  end(lease);
  expect(running.signal.aborted).toBe(true);
  const { spentMicroUsd, ...before } = lease.status();
  expect(before).toMatchObject({ state: "closed", reason, cutOff: true });
  lease.settle(running, 7, false);
  expect(lease.status()).toEqual({ ...before, spentMicroUsd: spentMicroUsd + 7 });
});
test("the deadline holds for a request that ends after it, before anything calls tick", () => {
  const { clock, lease } = make(); lease.open(ARGS); const t = ticket(lease);
  clock.t = 60 * 60_000; lease.settle(t, 5, true);
  expect(lease.status()).toMatchObject({ state: "closed", reason: "deadline", cutOff: true, succeeded: 0, spentMicroUsd: 5 });
});
test("the status and a refusal hold the deadline too", () => {
  const { clock, lease } = make(); lease.open({ ...ARGS, maxFailures: 1 }); clock.t = 60 * 60_000;
  expect(lease.status()).toMatchObject({ state: "closed", reason: "deadline" });
  clock.t = 0; lease.open({ ...ARGS, maxFailures: 1 }); clock.t = 60 * 60_000; lease.refused();
  expect(lease.status()).toMatchObject({ reason: "deadline", refused: 0 });
});
test("close and open hold the deadline too", () => {
  const { clock, lease } = make(); lease.open(ARGS); clock.t = 60 * 60_000;
  expect(lease.close()).toMatchObject({ reason: "deadline" });
  lease.open(ARGS); clock.t = 120 * 60_000;
  expect(lease.open(ARGS)).toMatchObject({ state: "open", minutesLeft: 60 });
});
test("failures in a row do not carry over to the next lease", () => {
  const { lease } = make(); lease.open(ARGS); lease.refused(); lease.refused(); lease.close();
  lease.open(ARGS); lease.refused();
  expect(lease.status()).toMatchObject({ state: "open", refused: 1 });
});
test("a late answer does not touch the next lease, even one with the same run id", () => {
  const { lease } = make(); lease.open(ARGS); const old = ticket(lease, 2_000_000); lease.close();
  lease.open(ARGS); ticket(lease, 1_000_000); lease.settle(old, 5_000_000, true, true);
  expect(lease.status()).toMatchObject({ state: "open", spentMicroUsd: 0, succeeded: 0 });
  expect(lease.admit("messages", 1)).toBe("busy");
});
test("a ticket settles once", () => {
  const { lease } = make(); lease.open(ARGS); const t = ticket(lease, 1_000_000);
  lease.settle(t, 5, true); lease.settle(t, 5, true);
  expect(lease.status()).toMatchObject({ succeeded: 1, spentMicroUsd: 5 });
  ticket(lease, 1_000_000); expect(lease.admit("messages", 1)).toBe("busy");
});
test.each([NaN, -1, Infinity])("a cost of %p never widens the budget", (cost) => {
  const { lease } = make(); lease.open(ARGS);
  const t = ticket(lease, cost); expect(lease.admit("messages", 1)).toBe("busy");
  lease.settle(t, cost, true);
  expect(lease.status()).toMatchObject({ state: "closed", reason: "budget" });
  expect(Number.isFinite(lease.status().spentMicroUsd)).toBe(true);
});
test("the smallest and the largest values are accepted, and nothing else is passed on", () => {
  const small = { run: "0123456789ab", minutes: 1, budgetUsd: 0.01, maxInFlight: 1, maxFailures: 1 };
  const large = { run: "f".repeat(12), minutes: 1440, budgetUsd: 100, maxInFlight: 16, maxFailures: 100 };
  expect(parseOpen(small)).toEqual(small);
  expect(parseOpen(large)).toEqual(large);
});
test.each<[string, unknown]>([
  ["nothing", null], ["a list", [ARGS]], ["a missing key", { ...ARGS, run: undefined }],
  ["four keys", { run: ARGS.run, minutes: 60, budgetUsd: 1, maxInFlight: 2 }],
  ["a run id in a list", { ...ARGS, run: [ARGS.run] }], ["a long run id", { ...ARGS, run: "a".repeat(13) }],
  ["a run id with a line break", { ...ARGS, run: ARGS.run + String.fromCharCode(10) }],
  ["part of a minute", { ...ARGS, minutes: 1.5 }], ["minutes as text", { ...ARGS, minutes: "60" }],
  ["a budget as text", { ...ARGS, budgetUsd: "1" }], ["a budget that is no number", { ...ARGS, budgetUsd: NaN }],
  ["none at once", { ...ARGS, maxInFlight: 0 }], ["17 at once", { ...ARGS, maxInFlight: 17 }], ["half a request", { ...ARGS, maxInFlight: 1.5 }],
  ["no failures", { ...ARGS, maxFailures: 0 }], ["101 failures", { ...ARGS, maxFailures: 101 }], ["half a failure", { ...ARGS, maxFailures: 1.5 }],
])("%s is refused as well", (_n, value) => expect(() => parseOpen(value)).toThrow("bad-request"));
