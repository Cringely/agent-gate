# Decision log

One entry per consequential choice, written when the choice is made. Entries name roles, never people. Decisions made before this repository existed, including the sandbox design, are in agent-harness-core's `docs/decision-log.md`.

## 2026-12-29: CI starts with two checks (agent-harness-core #236)

- Choice: `bun test` and the Gitleaks scan are the required checks, copied from agent-harness-core with the scan's test. CodeQL is required once it has code to scan.
- Rejected: agent-harness-core's two Pester jobs, because there is no PowerShell here. A register of security controls now, because there is one control so far. The pull request that adds the broker brings it.
- Drafted by: coordinator. Decided by: coordinator, as a reversible default the operator may overturn.

## 2026-12-29: the sandbox code is owned from the change that makes it usable (agent-harness-core #236)

- Choice: `tools/sandbox/` stays out of `.github/CODEOWNERS` while it is being built. The change that completes the runner, the patch gate and publishing adds it, before the first real run. Sandbox tests live beside the code, because `/test/` is owned.
- Why: the approved sandbox design sets that point. Until then nothing runs the code, so the App's approval and CI are enough to merge it.
- Rejected: owning `/tools/` from the start, which asks the operator to order every build step's merge.
- Accepted: a flaw the App misses can sit in `master` until that change, so the change that adds the ownership is reviewed against the whole folder, not only its own diff.
- Drafted by: coordinator. Decided by: coordinator, as a reversible default the operator may overturn.
