export const CODES = [
  "ok",
  // start
  "run-active", "run-pending", "lease-open", "gateway-down", "gateway-stale", "too-many-failures",
  "config-invalid", "task-invalid", "tool-stale", "cwd", "unknown-pr", "probe-target", "probe-answered",
  "worker-locked", "reset-failed", "worker-down", "proxmox",
  // collect
  "no-run", "not-started", "still-running", "already-collected", "deadline", "budget", "failures",
  "server-tool", "lease-lost", "all-refused", "no-model-call", "no-tool-use", "job-unfinished", "stream-full", "empty-patch",
  "check-failed", "result-invalid", "result-size",
  // patch gate
  "patch-size", "patch-unreadable", "file-count", "diff-size", "mode", "binary", "path-unsafe",
  "path-refused", "case-clash", "check-file-changed", "hidden-character",
  // checks and publishing
  "not-collected", "already-published", "run-failed", "check-setup", "canary-missed", "secret",
  "identity", "term", "attribution", "closing-keyword", "path-mismatch",
  "push-failed", "head-mismatch", "publish-failed", "tool-moved",
  // other
  "abandoned", "locked", "usage", "internal",
] as const;
export type Code = (typeof CODES)[number];
