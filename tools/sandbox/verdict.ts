// Whether a finished run counts, from the broker's lease and the worker's own status file.
import type { LeaseStatus } from "./broker/lease";
import type { Code } from "./codes";
import { hasShape, isWhole, parseStrict, type Test } from "./json";

const STAGES = ["unpack", "install", "agent", "patch", "check", "done"] as const;
export interface JobStatus { version: 1; stage: (typeof STAGES)[number]; agentExit: number; streamFull: boolean; toolCalls: number; toolDenied: number; checkBefore: number; check: number }

// What a shell reports, or the -1 that sbx writes for a step that never ran.
const isExit: Test = (value) => Number.isInteger(value) && (value as number) >= -1 && (value as number) <= 255;
const SHAPE = {
  version: (value) => value === 1,
  stage: (value) => STAGES.includes(value as JobStatus["stage"]),
  agentExit: isExit, streamFull: (value) => typeof value === "boolean", toolCalls: isWhole, toolDenied: isWhole, checkBefore: isExit, check: isExit,
} satisfies Record<keyof JobStatus, Test>;

// The worker writes these bytes, so anything that is not exactly the contract is no status.
export function parseJobStatus(bytes: Uint8Array): JobStatus | null {
  try {
    const value = parseStrict(bytes);
    return hasShape(value, SHAPE) ? (value as unknown as JobStatus) : null;
  } catch {
    return null;
  }
}

// "ok" or why not. The order matters: the first reason that holds is the one the coordinator sees.
export function verdict(lease: LeaseStatus, job: JobStatus | null, patchBytes: number): Code {
  // Whatever cutOff says, because repeated refusals can end a lease while no request is running.
  if (lease.reason === "server-tool" || lease.reason === "failures") return lease.reason;
  // Without cutOff the work was done before the limit was reached.
  if (lease.cutOff && (lease.reason === "deadline" || lease.reason === "budget")) return lease.reason;
  if (job === null || job.stage !== "done") return "job-unfinished";
  // The record of what the agent did ended before the agent did, or could not be kept. sbx ends the agent then.
  if (job.streamFull) return "stream-full";
  if (lease.succeeded === 0) return lease.refused > 0 ? "all-refused" : "no-model-call";
  // A time limit, a turn limit or an API error left the work half done, even if the check passes. It comes after the
  // line above only because those codes say more. A request that was still running at the runner's own close says the same,
  // and it is the broker's word against that of the worker, which writes the status.
  if (job.agentExit !== 0 || lease.cutOff) return "job-unfinished";
  if (job.toolCalls === 0) return "no-tool-use";
  if (job.toolDenied >= job.toolCalls) return "all-refused";
  if (patchBytes === 0) return "empty-patch";
  return job.check === 0 ? "ok" : "check-failed";
}
