# Decision log

One entry per consequential choice, written when the choice is made. Entries name roles, never people. Decisions made before this repository existed, including the sandbox design, are in agent-harness-core's `docs/decision-log.md`.

## 2026-12-29: CI starts with two checks (agent-harness-core #236)

- Choice: `bun test` and the Gitleaks scan are the required checks, copied from agent-harness-core with the scan's test. CodeQL is required once it has code to scan.
- Rejected: agent-harness-core's two Pester jobs, because there is no PowerShell here. A register of security controls now, because there is one control so far. The first sandbox pull request adds it.
- Drafted by: coordinator. Decided by: coordinator, as a reversible default the operator may overturn.
