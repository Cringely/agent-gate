import type { Code } from "./codes";
// A check said no. Exit code 2.
export class SandboxRefusal extends Error {
  constructor(readonly code: Code) { super(code); this.name = "SandboxRefusal"; }
}
// Something broke. Exit code 1. detail goes to the run's log, never to the coordinator.
export class SandboxError extends Error {
  constructor(readonly code: Code, readonly detail = "") { super(code); this.name = "SandboxError"; }
}
