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

## 2026-12-29: the gateway's cards are matched by slot, not by full name (agent-harness-core #236)

- Choice: the netplan file matches `en*s18` for the home card and `en*s19` for the sandbox card.
- Why: the same card has another name on another machine type, and with full names the gateway had no network on one of the two types tried. That Proxmox uses these slots for `net0` and `net1` is not confirmed yet. The build on the real host has to show it.
- Rejected: full names. Hardware addresses, because the second card does not exist when the script runs.
- Drafted by: task worker. Decided by: task worker, as a reversible default the coordinator or operator may overturn.

## 2026-12-29: the gateway build waits for a real login before it keeps the new SSH settings (agent-harness-core #236)

- Choice: the build asks for a login as root from the workstation, looks for it in the journal for about five minutes, and puts the old settings back when none comes.
- Why: a mistake in the new settings would otherwise leave a machine nobody can enter. The script holds no private key, so it cannot log in by itself.
- Rejected: only `sshd -t`, which accepts a file that locks everybody out. A throwaway key made by the script, which would prove that key and not the administrator's.
- Drafted by: task worker. Decided by: task worker, as a reversible default the coordinator or operator may overturn.

## 2026-12-29: the host scripts are rendered, and the watch compares whole firewall files (agent-harness-core #236)

- Choice: `render.ts` fills the host's values into the scripts as well as the templates. The scripts refuse to run on a host with another name, except `preflight.sh` and the plain `host-watch.sh`. `host-watch.sh` wants the machines' firewall files to equal the rendered ones byte for byte.
- Why: `preflight.sh` is sent on stdin and has no file beside it to read, and one place then checks every value. The firewall file used during a build also says `enable: 1`, but lets a machine reach the whole public web, so looking for that line alone would let a half-finished gateway start.
- Rejected: a values file that each script reads, which would be shell code from outside the repository run as root. Looking only for `enable: 1`.
- Drafted by: task worker. Decided by: task worker, as a reversible default the coordinator or operator may overturn.
