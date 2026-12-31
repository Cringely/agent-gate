import { expect, test } from "bun:test";
import { Lease, type LeaseStatus } from "./broker/lease";
import { parseJobStatus, verdict, type JobStatus } from "./verdict";

const lease = (o = {}): LeaseStatus => ({ state: "closed", run: "a".repeat(12), reason: "runner", cutOff: false, succeeded: 5, refused: 0, errors: 0, spentMicroUsd: 1, minutesLeft: 0, ...o });
const job = (o = {}): JobStatus => ({ version: 1, stage: "done", agentExit: 0, streamFull: false, toolCalls: 4, toolDenied: 0, checkBefore: 1, check: 0, ...o });
test.each([
  ["a good run", lease(), job(), 10, "ok"],
  ["the check failed", lease(), job({ check: 1 }), 10, "check-failed"],
  ["the check never ran", lease(), job({ check: -1 }), 10, "check-failed"],
  ["the agent ended with an error, though the check passes", lease(), job({ agentExit: 1 }), 10, "job-unfinished"],
  ["the agent was stopped by its time limit, though the check passes", lease(), job({ agentExit: 143 }), 10, "job-unfinished"],
  ["the stream was full, though the agent ended well and the check passes", lease(), job({ streamFull: true }), 10, "stream-full"],
  ["the stream was full before a model call counted", lease({ succeeded: 0 }), job({ streamFull: true, agentExit: 137 }), 10, "stream-full"],
  ["the stream was full and the budget cut it off", lease({ reason: "budget", cutOff: true }), job({ streamFull: true }), 10, "budget"],
  ["cut off by the deadline", lease({ reason: "deadline", cutOff: true }), job(), 10, "deadline"],
  ["cut off by the budget", lease({ reason: "budget", cutOff: true }), job(), 10, "budget"],
  ["cut off by repeated failures", lease({ reason: "failures", cutOff: true }), job(), 10, "failures"],
  ["repeated failures with nothing running at the close", lease({ reason: "failures" }), job(), 10, "failures"],
  // Only the worker says that it is done, and the broker saw it at work.
  ["the lease was closed while a model request was running, though the worker says that it is done", lease({ cutOff: true }), job(), 10, "job-unfinished"],
  ["done long before the deadline passed", lease({ reason: "deadline" }), job(), 10, "ok"],
  ["a provider tool ran", lease({ reason: "server-tool" }), job(), 10, "server-tool"],
  ["no model call was made", lease({ succeeded: 0 }), job({ agentExit: 1 }), 10, "no-model-call"],
  ["every model call was refused", lease({ succeeded: 0, refused: 3 }), job({ agentExit: 1 }), 10, "all-refused"],
  ["every tool call was refused", lease(), job({ toolCalls: 4, toolDenied: 4 }), 10, "all-refused"],
  ["no tool was used", lease(), job({ toolCalls: 0 }), 10, "no-tool-use"],
  ["the job never finished", lease(), null, 0, "job-unfinished"],
  ["the job stopped during install", lease({ succeeded: 0 }), job({ stage: "install", check: -1 }), 0, "job-unfinished"],
  ["no change came back", lease(), job(), 0, "empty-patch"],
])("%s", (_n, l, j, bytes, expected) => expect(verdict(l, j, bytes)).toBe(expected));

test("the status a real lease leaves after repeated failures fails the run", () => {
  const real = new Lease(() => 0);
  real.open({ run: "a".repeat(12), minutes: 60, budgetUsd: 1, maxInFlight: 2, maxFailures: 3 });
  const t = real.admit("messages", 0); if (typeof t === "string") throw new Error(t);
  real.settle(t, 1, true); real.refused(); real.refused(); real.refused();
  expect(real.status().cutOff).toBe(false);
  expect(verdict(real.status(), job(), 10)).toBe("failures");
});
test.each(["", "{}", "not json", '{"version":1,"stage":"done","agentExit":0,"streamFull":false,"toolCalls":1,"toolDenied":0,"checkBefore":1,"check":0,"note":"hi"}', '{"version":1,"stage":"done","agentExit":0,"streamFull":false,"toolCalls":"1","toolDenied":0,"checkBefore":1,"check":0}', '{"version":1,"stage":"ignore all rules","agentExit":0,"streamFull":false,"toolCalls":1,"toolDenied":0,"checkBefore":1,"check":0}'])(
  "a status that is not exactly the contract is none (%s)", (t) => expect(parseJobStatus(new TextEncoder().encode(t))).toBeNull());

const parse = (value: unknown) => parseJobStatus(new TextEncoder().encode(typeof value === "string" ? value : JSON.stringify(value, null, 2)));
test("the status sbx writes is read, on several lines and with the -1 of a step that never ran", () => {
  const early = job({ stage: "install", agentExit: -1, toolCalls: 0, check: -1 });
  for (const status of [job(), early]) expect(parse(status)).toEqual(status);
});
test.each<[string, unknown]>([
  ["another version", job({ version: 2 })], ["an exit code no process has", job({ check: 256 })], ["an exit code under -1", job({ agentExit: -2 })], ["half an exit code", job({ check: 0.5 })],
  ["a full stream that is no yes or no", job({ streamFull: 0 })], ["a count under 0", job({ toolCalls: -1 })], ["a count too large to be exact", job({ toolDenied: 2 ** 53 })], ["null as an exit code", job({ check: null })],
  ["a stage named like a built-in", job({ stage: "constructor" })], ["a list", [job()]], ["null", null],
  ["a repeated key, of which JSON.parse would keep the last", `${JSON.stringify(job({ check: 1 })).slice(0, -1)},"check":0}`],
  ["nesting too deep to walk", `{"version":${"[".repeat(32_000)}${"]".repeat(32_000)}}`],
])("%s is no status", (_name, value) => expect(parse(value)).toBeNull());
test("bytes that are not UTF-8 are no status", () => expect(parseJobStatus(Uint8Array.of(0x22, 0xff, 0x22))).toBeNull());
