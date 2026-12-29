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

## 2026-12-29: the broker's lists hold what the capture saw (agent-harness-core #236)

- Choice: `tools/sandbox/broker/rules.json` allows the names in `capture/shape.json`, plus the few that the scripted answers could not cause. Those are thinking blocks sent back, images, documents, `citations`, `caller`, a tool typed `custom`, the header of a nested subagent and the `count_tokens` endpoint. A test lists them, so any other addition fails until it is declared.
- Choice: the worker may not send the OAuth beta. The broker adds it in subscription mode.
- Rejected: keeping names the docs mention and no capture sent, such as `tool_choice`, `temperature`, `output_config.format` and the 1M context beta. A run that needs one is refused with a code, and the name can then be added on evidence.
- Drafted by: worker agent. Decided by: worker agent within the coordinator's brief, as a reversible default the operator may overturn.
