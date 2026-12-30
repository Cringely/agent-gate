import { expect, test } from "bun:test";
import { ACTIONS, decide, LEASE_VIEWS, RUN_STATES, type Action } from "./states";

// Typed from the plan's table, not from the code. The three answers are for a lease that is closed, open or unreachable.
const START = { none: ["go", "lease-open", "gateway-down"], starting: ["run-active", "run-active", "run-active"], running: ["run-active", "run-active", "run-active"], collecting: ["run-active", "run-active", "run-active"],
  collected: ["run-pending", "run-pending", "run-pending"], publishing: ["run-pending", "run-pending", "run-pending"], published: ["go", "lease-open", "gateway-down"], failed: ["go", "lease-open", "gateway-down"] };
const same = (v: string) => [v, v, v];
const COLLECT = { none: same("no-run"), starting: same("not-started"), running: ["go", "go", "gateway-down"], collecting: ["go", "go", "gateway-down"],
  collected: same("already-collected"), publishing: same("already-collected"), published: same("already-collected"), failed: same("already-collected") };
const PUBLISH = { none: same("no-run"), starting: same("not-collected"), running: same("not-collected"), collecting: same("not-collected"), collected: same("go"), publishing: same("go"), published: same("already-published"), failed: same("run-failed") };
const all = (v: string) => Object.fromEntries(RUN_STATES.map((s) => [s, same(v)]));
const TABLE: Record<Action, Record<string, string[]>> = { start: START, collect: COLLECT, publish: PUBLISH, status: all("go"), abandon: all("go") };

test("every state, lease and action gives the planned answer", () => {
  let seen = 0;
  for (const action of ACTIONS) for (const run of RUN_STATES) LEASE_VIEWS.forEach((lease, i) => {
    expect(`${run} ${lease} ${action}: ${decide(run, lease, action)}`).toBe(`${run} ${lease} ${action}: ${TABLE[action][run]![i]}`);
    seen++;
  });
  expect(seen).toBe(120);
});

test("a lease view nobody planned never lets a run start", () => expect(decide("none", "" as any, "start")).toBe("gateway-down"));
