// Which command may run in which state. A crash leaves the state as it was written, so every state has an answer here.
import type { Code } from "./codes";

export const RUN_STATES = ["none", "starting", "running", "collecting", "collected", "publishing", "published", "failed"] as const;
export const LEASE_VIEWS = ["closed", "open", "unreachable"] as const;
export const ACTIONS = ["start", "status", "collect", "publish", "abandon"] as const;
export type RunState = (typeof RUN_STATES)[number];
export type LeaseView = (typeof LEASE_VIEWS)[number];
export type Action = (typeof ACTIONS)[number];

export function decide(run: RunState, lease: LeaseView, action: Action): "go" | Code {
  switch (action) {
    case "status":
    case "abandon":
      return "go";
    case "start":
      if (run === "starting" || run === "running" || run === "collecting") return "run-active";
      if (run === "collected" || run === "publishing") return "run-pending";
      // Closed is asked for by name, so that a lease view nobody planned cannot start a run.
      return lease === "open" ? "lease-open" : lease === "closed" ? "go" : "gateway-down";
    case "collect":
      if (run === "none") return "no-run";
      if (run === "starting") return "not-started";
      if (run !== "running" && run !== "collecting") return "already-collected";
      return lease === "unreachable" ? "gateway-down" : "go";
    case "publish":
      if (run === "collected" || run === "publishing") return "go";
      return run === "none" ? "no-run" : run === "published" ? "already-published" : run === "failed" ? "run-failed" : "not-collected";
  }
}
