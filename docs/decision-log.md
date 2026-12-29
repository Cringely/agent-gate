# Decision log

One entry per consequential choice, written when the choice is made. Entries name roles, never people. Decisions made before this repository existed, including the sandbox design, are in agent-harness-core's `docs/decision-log.md`.

## 2026-12-29: CI starts with two checks (agent-harness-core #236)

- Choice: `bun test` and the Gitleaks scan are the required checks, copied from agent-harness-core with the scan's test. CodeQL is required once it has code to scan.
- Rejected: agent-harness-core's two Pester jobs, because there is no PowerShell here. A register of security controls now, because there is one control so far. The first sandbox pull request adds it.
- Drafted by: coordinator. Decided by: coordinator, as a reversible default the operator may overturn.

## 2026-12-29: the sandbox code is owned from the change that makes it usable (agent-harness-core #236)

- Choice: `tools/sandbox/` stays out of `.github/CODEOWNERS` while it is being built. The change that completes the runner, the patch gate and publishing adds it, before the first real run. Sandbox tests live beside the code, because `/test/` is owned.
- Why: the approved sandbox design sets that point. Until then nothing runs the code, so the App's approval and CI are enough to merge it.
- Rejected: owning `/tools/` from the start, which asks the operator to order every build step's merge.
- Accepted: a flaw the App misses can sit in `master` until that change, so the change that adds the ownership is reviewed against the whole folder, not only its own diff.
- Drafted by: coordinator. Decided by: coordinator, as a reversible default the operator may overturn.

## 2026-12-29: the reviewer App may approve pull requests here (agent-harness-core #236)

- Choice: the App's review can be an approval in this repository, as in agent-harness-core, and an approved pull request outside the owned paths can be merged on it.
- Why: the sandbox comes in several stacked pull requests. CI, the App's review and the later ownership of the sandbox's folder guard them, and nothing runs the code before that ownership is in place.
- Rejected: comments only, which leaves every merge to the operator.
- Accepted: a wrong approval can merge a flaw. Going back is one setting, and a merge made until then has to be reverted.
- Drafted by: coordinator. Decided by: operator.

## 2026-12-29: the register of security controls comes with the broker (agent-harness-core #236)

- Choice: the pull request that adds the broker brings the register of security controls. The first entry of this log gave that to the first sandbox pull request.
- Why: the first sandbox pull request adds the capture tools, and no control of the sandbox while it runs an agent. Its one check is `merge.ts`, on what gets committed. The broker is the first control of a run.
- Rejected: a register now, which would list no control of a run.
- What CodeQL waits for: its default setup needs code on the default branch, which so far holds only the two test files of the secret scan, and the check can be required only after one finished analysis. So it follows the first merge that brings code.
- Drafted by: worker agent. Decided by: coordinator, as a reversible default the operator may overturn.
