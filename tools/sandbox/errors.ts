import type { Code } from "./codes";
// These exit codes are for the commands the coordinator calls. The tools in capture/ do not follow them.
// A check said no. Exit code 2.
export class SandboxRefusal extends Error {
  constructor(readonly code: Code) { super(code); this.name = "SandboxRefusal"; }
}
// Something broke. Exit code 1. detail goes to the run's log, never to the coordinator.
export class SandboxError extends Error {
  constructor(readonly code: Code, readonly detail = "") { super(code); this.name = "SandboxError"; }
}
