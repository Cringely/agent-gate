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

## 2026-12-29: the broker's lists hold what the capture saw (agent-harness-core #236)

- Choice: `tools/sandbox/broker/rules.json` allows the names in `capture/shape.json`, plus the few that the scripted answers could not cause. Those are thinking blocks sent back, images, documents, `citations`, `caller`, a tool typed `custom`, the header of a nested subagent and the `count_tokens` endpoint. A test lists them, so any other addition fails until it is declared.
- Choice: the worker may not send the OAuth beta. The broker adds it in subscription mode.
- Rejected: keeping names the docs mention and no capture sent, such as `tool_choice`, `temperature`, `output_config.format` and the 1M context beta. A run that needs one is refused with a code, and the name can then be added on evidence.
- Drafted by: worker agent. Decided by: worker agent within the coordinator's brief, as a reversible default the operator may overturn.

## 2026-12-29: a request body may have 4 MiB (agent-harness-core #236)

- Choice: `maxBodyBytes` is 4 MiB. The plan had 32 MiB, which was never the value on `master`. The broker also collects memory before it checks each body.
- Why: a body of empty objects needs up to about 60 times its size once it is parsed. The gateway gives the broker 700 MB, and a broker that is killed loses the lease and what was spent.
- Measured: `main.ts` on Linux under that limit without swap, with an open lease and eight hostile bodies of the full size at once, in several rounds and shapes. With 8 MiB it was killed, also with the collection. With 6 MiB it was killed without the collection. With it one run each of three shapes survived, at up to 666 MiB. With 4 MiB and the collection it survived and answered in all 33 runs, each with a new broker. The highest peak was 584 MiB, and 627 MiB with 16 more bodies of the full size held by running requests. With 4 MiB and no collection it survived too, but peaked at 696 MiB.
- Accepted: some 70 MiB of room is not much, and the gateway itself has not been tried.
- Accepted: a request over 4 MiB is refused. The largest captured body has 200 KB, but no capture held an image or a long conversation. A run that needs more shows up as status 413 at the client.
- Rejected: 6 MiB, because it leaves almost no room. Counting the bodies that wait for a parse against a smaller number, because they are parsed one after the other and it is the leftovers that add up. Limiting the number of values in a body, a new rule that would need its own evidence.
- Drafted by: worker agent. Decided by: worker agent within the coordinator's brief, as a reversible default the operator may overturn.

## 2026-12-29: a JSON key that is a whole number is refused (agent-harness-core #236)

- Choice: the broker refuses a body with such a key, code `json`, before it parses it. Keys whose digits are written as escapes count too. Keys of more than ten digits pass, because they cannot be a list index and cost no more than other keys.
- Why: Bun keeps such keys as a list with room up to the number, so the 9 bytes `{"999":0}` take 8 KB. The measurement in the entry above missed this shape. One body of 1 MB killed the broker under its 700 MB, and the lease and what was spent were lost.
- Measured: the same setup on Linux. Before, one body of 500 KB peaked at 431 MiB and one of 1 MB was killed. Now that body is refused at 14 MiB, and eight of 4 MiB at once for eight rounds peak at 82 MiB. Of the shapes tried that are still accepted, eight at once peaked at 506 MiB for empty objects and at 459 MiB for nested objects with different keys, the dearest by a single check.
- Accepted: a tool input or a tool schema with a whole number as a key is refused, and each such request counts as a failure of the run. None of the 34 captured bodies has one. Such a key inside file text is not affected, because its quotes are escaped there.
- Rejected: a smaller body limit, which would have to be under about 800 KB. A limit on the number of values, because 90,000 of these are enough. The same pattern without a limit on the digits, because it gives up on a string of three million digits and then misses the keys behind it.
- Drafted by: worker agent. Decided by: worker agent within the coordinator's brief, as a reversible default the operator may overturn.

## 2026-12-29: no pictures and no documents (agent-harness-core #236)

- Choice: `image` and `document` leave the content blocks that `tools/sandbox/broker/rules.json` allows. This narrows the entry above about what the capture saw.
- Why: no capture sent one. The broker expects a cost from a body's size, and a small file of pages can cost many times that, so several such requests at once could pass the budget by far more than one request.
- Accepted: a task that makes the agent read a picture or a PDF ends in a refusal.
- Accepted: for text the expected cost is a guess by size too, and nobody has confirmed it as the most a request can cost. So the requests that run at once can still pass the budget together, and not only by one of them.
- Rejected: holding the price of a full context for each such block, a new estimate that nothing here could confirm.
- Choice: the kinds of sources and the code that checks them stay, although no block on the lists can carry one now. The day pictures are let in again, an address must not come in with them.
- Choice: only a successful messages request sets the count of failures in a row back. A successful `count_tokens` is free, so a hostile worker could use one after each failure and never reach the limit.
- Drafted by: coordinator. Decided by: coordinator, as a reversible default the operator may overturn.

## 2026-12-29: the firewall probe has three words (agent-harness-core #236)

- Choice: `broker/probe.ts` says `answered` only for a connection that was made, `refused` for one that failed and `blocked` for silence. A check of a firewall accepts only `blocked`, and the control that shows the device is on accepts only `answered`.
- Why: Bun 1.3.14 reports a missing route as a refused connection. When a refusal counted as an answer, a control that could not reach the device passed, and the silence of a device that was off then looked like a firewall.
- Rejected: counting a refusal as `blocked`, because an open way to a device that refuses would then pass for a firewall. A parameter that says who asks, because the caller can compare a word just as well.
- Drafted by: worker agent. Decided by: coordinator, as a reversible default the operator may overturn.

## 2026-12-29: an upload that never finishes loses its connection (agent-harness-core #236)

- Choice: when a body has not arrived in time, the broker also sets a one-second idle limit on that one connection. Bun 1.3.14 then ends it a few seconds after the answer, also while bytes still trickle in.
- Measured: on Linux over real sockets, 160 stalled uploads of nearly 4 MiB in 20 rounds of 8, with a read limit of half a second. Without the limit the memory in use did not grow, so the bodies are freed, but all 160 connections were still open 15 seconds after the last round. With it none was. Uploads in chunks gave the same result.
- Rejected: an idle limit for the whole server, because it also ends a streamed answer that is silent for longer. The header `connection: close`, because Bun sends it and leaves the connection open.
- Accepted: a connection without a request, or one that was answered before its body was read, still has no limit.
- Drafted by: worker agent. Decided by: coordinator, as a reversible default the operator may overturn.

## 2026-12-29: the sandbox may not change the git hooks (agent-harness-core #236)

- Choice: `core/claude/hooks` joins the trees that the patch gate refuses. The entry "the patch gate covers more ways to a green check" widens this to all of `core/claude`.
- Why: the push runs `pre-push` from the pinned clone's copy of that folder, with the GitHub token in its environment. A hook that a worker wrote would run there after its merge, and the planted faults would not show an added side effect.
- Rejected: resting on the code-owner merge alone, because that is one person reading one diff.
- Drafted by: coordinator. Decided by: coordinator, as a reversible default the operator may overturn.

## 2026-12-29: the patch gate covers more ways to a green check (agent-harness-core #236)

- Choice: the gate also refuses `node_modules` at any depth, all of `core/claude`, a change to the snapshot file of a check file, a new `h.ts` beside the check file `h.js/index.ts`, the deletion of any file that Bun loads before a check file of the same name, and private-use characters, the blank braille pattern and every unusual space in added lines. It stops when `bunfig.toml` preloads a file that `gate/refused.json` does not cover, or cannot be read.
- Why: each of these let a patch change what a check runs or expects while every listed file stayed the same, steer an agent after a merge, or show the reader of a diff something else than what is there.
- Measured with Bun 1.3.14 on Windows and Linux: of 193 planted names and places, `node_modules` was the only one that changed an import and was not yet covered. Of all pairs from 50 file names with 26 import forms, the rule for stand-ins misses only letter case clashes, which are refused on their own. `bun test` reads `preload` from `[test]`, `bun run` from the top of the file, and neither from another table.
- Accepted: a line that holds a hidden character of any kind can only be deleted from the sandbox, not edited. agent-harness-core has ten. Seven were refused before this change. The other three hold a private-use character, which only this change refuses, and lie in `account/claude`, which is refused anyway.
- Accepted: the stop for `bunfig.toml` reaches the caller as `patch-unreadable`, as every other stop does. What a preloaded file imports is not looked at.
- Rejected: `path-refused` for that stop, because no other patch would help. Listing the folders of `core/claude` one by one, because the next one would be open. Asking Bun's resolver inside the gate, because the returned files would have to be on disk. Taking the unusual spaces out in `stripHidden` too, because it also cleans text for people and would join two words.
- Drafted by: worker agent. Decided by: worker agent within the coordinator's brief, as a reversible default the operator may overturn.

## 2026-12-29: only known keys in the settings files that Bun reads (agent-harness-core #236)

- Choice: the gate stops when a `package.json`, `bunfig.toml`, `tsconfig.json` or `jsconfig.json` in the commit cannot be read or has a key that `settings` in `gate/refused.json` does not list, and when the commit has an `.env` file that Bun reads. The list holds what agent-harness-core uses, `name`, `private` and `scripts`, and the two places of `preload`. No key of the other two files is on it.
- Why: a patch may not change these files, but a key in them can name a file that it may change. `extends` in `tsconfig.json` can name a file of any name, and that file can send a check's import anywhere.
- Measured with Bun 1.3.14 on Windows and Linux. A planted file was loaded or run through `extends`, `paths`, `baseUrl` and `jsxImportSource`, through `imports`, `exports` and the `main` of a folder, and through `test.root`. `NODE_PATH` in an `.env` file did it for `bun run` only. `loader`, `define` and `pathIgnorePatterns` in `bunfig.toml` change what a check sees or runs. No effect without an install: `workspaces`, `dependencies` with `file:`, `overrides`, `patchedDependencies`, the `install` settings and `.npmrc`. No effect at all: `browser`, `references`, `rootDirs`, `moduleSuffixes` and `plugins`.
- Accepted: a target with an ordinary `tsconfig.json` or with dependencies stops the gate until someone has looked at its keys and added them.
- Rejected: a list of the keys that point somewhere, because the next one would be open until someone tried it. Stopping only at `extends`, because `paths` and `baseUrl` do the same without it.
- Choice: `agent.md` joins the refused names, and `install/Install-Harness.ps1` and `install/Deps.ps1` the refused files, because a session hook runs them and shows an agent what they print. The cost is that work on the installer cannot be done in the sandbox.
- Drafted by: worker agent. Decided by: worker agent within the coordinator's brief, as a reversible default the operator may overturn.

## 2026-12-29: the patch gate runs as the operator (agent-harness-core #236)

- Choice: accepted for now that the gate's own process runs as the same user as its caller. It inherits no token, and nothing more separates the two.
- Why: a crafted patch that got git to run code could read the caller's environment or memory, or a stored login by its full path. On Linux a child with an empty environment read its parent's variables in a trial. What makes such a patch less likely are the size limit, the refusal of binary sections before git runs, keeping out the git settings of the user and the machine, and a git that the operator keeps up to date, which nothing here checks.
- Rejected: an account of its own on the operator's workstation, because it needs an administrator's setup there and hands the clone between two users. A container, because no such runtime is a requirement here.
- Drafted by: worker agent. Decided by: coordinator, as a reversible default the operator may overturn.

## 2026-12-29: what the commit under a patch may hold (agent-harness-core #236)

- Choice: the gate stops when the commit that the patch goes onto holds a link or a submodule anywhere, or a `.gitattributes` that sets anything but `text`, `text=auto` and `eol=lf`, which is what agent-harness-core uses. It has no link and no submodule.
- Why: the gate compares names. A check file that is a link has its text in another file, and a patch may change that one. The check runs on what `git archive` writes, and a run of git showed that `export-ignore` leaves a file out there, while `ident`, `working-tree-encoding` and `eol=crlf` change its text.
- Rejected: following links and protecting what they name, because a link can name a folder, another link or a place outside the repository. Stopping only at a link with a protected name, because a link higher up or one that a check reads does the same.
- Accepted: a green check is no proof against code that wants to deceive. With Bun 1.3.14 the code under test ended a failing run with exit code 0 through `process.exit(0)`, and also by putting another `expect` in place. The gate cannot see that. The review has to.
- Drafted by: worker agent. Decided by: worker agent within the coordinator's brief, as a reversible default the operator may overturn.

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

## 2026-12-29: a worker is finished once, and the runner gets its right to it last (agent-harness-core #236)

- Choice: `vm-finish.sh` refuses a worker that has the snapshot `clean`. It sets the runner's right after the snapshot, and `api-token.sh` sets that right only on a worker that has the snapshot.
- Why: a finish that fails deletes the worker's firewall file. The runner must have no right to start a worker in that state.
- Rejected: taking the right away at the start of a second finish, because that adds a step that can fail. Putting the old firewall file back when the compiler warns, because the cards have been set again by then and nobody has checked the two together.
- Accepted: a change to a finished worker's cards or firewall file means a new build.
- Drafted by: task worker. Decided by: task worker within the coordinator's brief, as a reversible default the coordinator or operator may overturn.

## 2026-12-29: one variable for the worker's dummy (agent-harness-core #236)

- Choice: the worker holds its dummy in `ANTHROPIC_AUTH_TOKEN` for both kinds of credential. `worker-setup.sh` still takes the kind, because the two setup scripts are called alike, but it changes nothing there.
- Why: with `CLAUDE_CODE_OAUTH_TOKEN` the client sends the OAuth beta itself. The broker refuses that from the worker, so every request of a subscription run would have been refused.
- Rejected: letting the worker send that beta value, because the broker adds it.
- Accepted: a subscription token has not been tried, so this may still change.
- Drafted by: coordinator. Decided by: coordinator, as a reversible default the operator may overturn.

## 2026-12-29: a failed read keeps the credential, and a crash writes none to the disk (agent-harness-core #236)

- Choice: the command that installs the credential writes it to a file beside the old one, refuses an empty one and then moves it into place. Before, a password manager that gave nothing left an empty file and a broker that could not start.
- Rejected: a script of its own on the gateway, because the command is one line and a script would have to be kept there too.
- Choice: `broker.service` sets `LimitCORE=0`, and the gateway hands crash dumps to no program: `kernel.core_pattern` is a plain name and `apport.service` is masked.
- Why: the broker's memory holds the credential. The kernel ignores the limit when it hands a dump to a program, and apport sets that up at every boot.
- Rejected: removing the apport packages. With one of the two that belong together gone, apt puts in `systemd-coredump`, which keeps dumps as well.
- Drafted by: coordinator. Decided by: coordinator for the outcome, worker agent for the form, as reversible defaults the operator may overturn.

## 2026-12-29: the machine build asks the preflight and the list of rights (agent-harness-core #236)

- Choice: `vm-build.sh` runs `preflight.sh` and makes no machine after a STOP. It also refuses while the list of users in Proxmox holds a right to the number of the new machine.
- Why: the preflight only told a person, who could go on. A right that stayed after a worker was destroyed would let the runner start the next one while it is still on the home network.
- Rejected: a switch to go on after a STOP. Taking such a right away by script, because it could belong to somebody else.
- Accepted: the preflight counts the room and memory for both machines, also when one of them is there already, so it can refuse a rebuild on a host that is nearly full.
- Drafted by: worker agent. Decided by: coordinator, as a reversible default the operator may overturn.

## 2026-12-29: a failed finish leaves a machine that reaches nothing (agent-harness-core #236)

- Choice: when the firewall's compiler warns, `vm-finish.sh` replaces the machine's firewall file with one that drops everything. Before, it deleted the file. This changes a part of the entry above on finishing a worker once.
- Why: without the file Proxmox filters nothing, and a person could still start the machine by hand.
- Rejected: only the sentence that warns against starting it.
- Drafted by: worker agent. Decided by: coordinator, as a reversible default the operator may overturn.

## 2026-12-29: the watch looks every minute (agent-harness-core #236)

- Choice: `host-watch.sh` runs every minute and no longer every 15. The same mail goes out once an hour at most, and at once again when its text changes or all was well in between.
- Why: nothing checks the filter when the runner starts the worker or a person starts a machine, so the time until the next look is the time a machine can run without it.
- Rejected: a hook in Proxmox that stops such a start, for now. It is the better answer, but it needs a storage for snippets on the host and has to be tried there.
- Accepted: a change to the firewall of any machine on the host that takes longer than half a minute to settle now stops the sandbox more often.
- Drafted by: worker agent. Decided by: coordinator, as a reversible default the operator may overturn.

## 2026-12-29: harness.tar has to match a hash in worker.env (agent-harness-core #236)

- Choice: the operator takes the hash of `harness.tar` where the file is made and puts it into `worker.env`. The build stops when the file on the machine has another one.
- Why: the file is copied by hand onto a machine with internet access, and what is in it runs beside the agent. Nothing noticed an old, cut or changed copy.
- Rejected: a hash in `pins.env`, because agent-harness-core changes far more often than this repository, and its commits are the operator's own.
- Drafted by: worker agent. Decided by: coordinator, as a reversible default the operator may overturn.

## 2026-12-29: Proxmox checks each start of a finished machine (agent-harness-core #236)

- Choice: both machines get a hookscript that ends a start when the host's rule, the firewall or the machine's file is wrong. It calls `host-watch.sh`, so the watch and the start use the same checks. The watch counts a machine without it, or with a changed one, as not closed off.
- Choice: `vm-finish.sh` sets it before anything else and before the snapshot. During the build there is none, because the build uses another firewall file and `vm-build.sh` checks before the first start.
- Why: the runner or a person could start a machine while its filter was wrong, and it ran until the next look of the watch. This replaces what the entry on the watch rejected for the time being.
- Rejected: turning the content type `snippets` on by script, because it changes a storage that other machines use. The checks themselves in the hook's file, because a second copy would drift.
- Accepted: when the scripts in `/root/sandbox` are gone or the firewall does not settle within half a minute, neither machine starts.
- Drafted by: worker agent. Decided by: coordinator, as a reversible default the operator may overturn.

## 2026-12-29: the watch and the start check compare everything that keeps a machine closed (agent-harness-core #236)

- Choice: `host-watch.sh` compares all settings of both machines with one expected text, and the host's loaded table with the whole rendered one. Before, it looked for single lines, so a card without the firewall, a card too many or an accept in front of the drop passed.
- Choice: left out are `meta`, `smbios1`, `vmgenid`, `digest`, `lock`, `parent`, the hardware address of a card and the number of the disk, because Proxmox makes them up or changes them, and `description` and `tags`, because they never reach the machine. Everything else counts, also a setting that nobody here knows.
- Choice: it also looks at the sandbox bridge, at the firewall bridge of each running card, at the firewall's options `nftables` and `ebtables` and at the kernel's switch that shows bridged traffic to the firewall. Each can be changed on Proxmox's web page or by another program while `pve-firewall status` still says that all is well.
- Choice: the worker starts only while the timer of the watch runs, so that a rebuild that ends without `timer-on` does not go unnoticed. The gateway starts without it, because it is needed before the worker is finished.
- Rejected: a list of settings that are not allowed, because the next one would be open. A looser comparison for a host that writes the settings in another form, because that would hide a real difference. The first finish shows such a form, and nothing starts until then.
- Accepted: any change to a finished machine on the web page stops both machines. Options of `qm start` itself are in no setting, and root can use them.
- Drafted by: worker agent. Decided by: worker agent within the coordinator's brief, as a reversible default the operator may overturn.

## 2026-12-29: agent and check share no place to write (agent-harness-core #236)

- Choice: each unit gets shared memory and message queues of its own and cannot reach `/run/lock` and `/var/crash`. `at` is closed like `cron`.
- Why: what the agent leaves in such a place could change how the check runs, and it is not in the patch.
- Rejected: emptying the two folders before each check, because closing them takes less and nothing in a job needs them.
- Drafted by: worker agent. Decided by: worker agent within the coordinator's brief, as a reversible default the operator may overturn.

## 2026-12-29: the host scripts after a comparison with Proxmox's own code (agent-harness-core #236)

- Choice: the watch, the start check and `vm-build.sh` want Proxmox's rule as the first one in the chain `FORWARD` of iptables, ip6tables and ebtables. Proxmox only looks whether it is there, so an accept of another program in front of it would let everything past while the firewall reads as running.
- Rejected: looking for an accept only, because a jump to a chain with one does the same. Looking at other tables, because an accept there ends nothing but that table.
- Accepted: a host on which another program puts a harmless rule first starts neither machine until that is changed.
- Choice: every firewall file ends with a drop for each direction. The policy alone lets two kinds of ICMP through.
- Choice: the host's table also drops what comes from one of the three firewall bridges and would leave by another interface, and what would come the other way. The input rule covers only what is for the host itself. In network namespaces such a packet was routed on before and is dropped now.
- Choice: `start-check.sh` starts with an empty environment, and `vm-finish.sh` names a phase of its own, `finish`. Before, a variable in the caller's environment could switch off the question about the timer for a real start.
- Choice: a stop gets 20 seconds before the kill, and one that fails counts as not stopped. A machine that is only starting holds back the stop and still reads as stopped.
- Choice: `vm-build.sh` refuses while the runner's user or token has a right to anything but the worker, or is in a group. Rejected: looking for everybody's rights on `/` and on pools, because administrators have those.
- Accepted: the runner's token can name another machine type for one start, and the check does not see that. No filter depends on it. Reading it from the running process afterward was not built for that reason.
- Drafted by: worker agent. Decided by: coordinator for the outcome, worker agent for the form, as reversible defaults the operator may overturn.

## 2026-12-29: the runner's config is held to more than the plan lists (agent-harness-core #236)

- Choice: beside the plan's rules, `config.ts` refuses a Proxmox address with a login, path or query, a host that begins with a hyphen, a path with a double quote, a token id that holds `=`, an effort the pinned client does not list, a device to probe that is not one IPv4 address, and hidden characters anywhere. A wrong config gives the code `config-invalid` and does not say which key.
- Why: these values end up in a request that carries the token, in an ssh config and on a command line. The refusal type carries a code only, so that no private value can reach the coordinator.
- Accepted: the operator has to compare a refused file with `config.example.json` by hand.
- Choice: the effort levels are a list, read from the pinned client. For a word it does not know, the client only warns and takes its default, so a run would have used another effort without a word. A new client can need a change to the list.
- Rejected: an upper limit for `maxDiffBytes`, because the file that owns it already has one.
- Drafted by: worker agent. Decided by: worker agent within the coordinator's brief, as a reversible default the operator may overturn.

## 2026-12-29: the runner's store is checked field by field (agent-harness-core #236)

- Choice: `store.ts` does not take a store in which a field is not of the form the runner writes, on reading and before writing. The command then ends with the error `internal`. A branch must have the form `sandbox/<task>-<run>`, and a stored run may not have the state `none`.
- Why: `start` goes ahead when it finds no run, so a damaged file read leniently could start a second run. `publish` pushes to the branch the store names.
- Accepted: after a change to the record, every command ends that way over an old store. The operator finishes or abandons the run first, or moves the store and the folder `runs` away together and loses the pull requests in it. The store alone is not enough, because one that is gone while runs are there is an error too.
- Accepted: fields that contradict each other pass, such as a run that failed with the code `ok`. The runner never writes that, and only an edit by hand could.
- Choice: the coordinator's line replaces a state or lease view that nobody planned with `failed` and `unreachable`, as it already does for an unknown code.
- Rejected: checking only the state. Reading a damaged file as an empty store.
- Drafted by: worker agent. Decided by: worker agent within the coordinator's brief, as a reversible default the operator may overturn.

## 2026-12-29: how the Proxmox client reads the machine back (agent-harness-core #236)

- Choice: after a rollback the client takes the snapshot the machine stands on from the snapshot list, whose entry `current` is the machine itself. By its code the config call returns the same value, but the 8.x API reference does not list it there.
- Choice: `stop` also waits for its task and reads the machine back. A stop that failed gives the code `proxmox`, because the list of codes has none of its own for it.
- Choice: a task gets 5 minutes by default. A rollback of the real disk has not been timed yet.
- Why: the API answers at once with a task id, whatever becomes of the task. A machine that was not reset would carry one run's files into the next.
- Rejected: comparing the whole config, because a rollback writes a new machine id each time. Trusting the task's `OK` alone.
- Drafted by: worker agent. Decided by: worker agent within the coordinator's brief, as a reversible default the operator may overturn.

## 2026-12-29: what the runner makes of an SSH answer (agent-harness-core #236)

- Choice: an error from the gateway or the worker names the command and the exit code and nothing the far side printed, not even in the detail for the log. ssh's own message is lost with it, so the README says how to run the same command by hand.
- Choice: a second `open` refuses with `lease-open`, and settings that the gateway will not take refuse with `config-invalid`. The list of codes has no closer one.
- Choice: a file is missing only when the worker's command ends with exit code 1. Any other failure is `worker-down`, so a lost connection during `collect` does not count as a failed run.
- Choice: the config refuses `%`, `$` and a backtick in the four paths that go into the ssh config, and on Linux a backslash.
- Choice: `start` goes on after the open only when the answer names an open lease of this run, and after the reset only when the worker says that no job is done. A snapshot with a finished job in it would have handed over an old result.
- Rejected: passing ssh's stderr on without hidden characters, because the worker can write to it and a crash would print it where a model reads. Escaping the three characters, because ssh has no escape for a variable in a path.
- Drafted by: worker agent. Decided by: worker agent within the coordinator's brief, as a reversible default the operator may overturn.

## 2026-12-29: how the runner's commands end (agent-harness-core #236)

- Choice: `collect` exits with 2 when the run it collected failed, although the command itself did its work. A script that looks only at the exit code must not take a failed run for a good one.
- Choice: `abandon` ends with an error when the worker could not be reset, after it has marked the run as failed. The line would otherwise read as done while the worker still holds the run. The same goes for a lease that was not seen closed, with the code `gateway-down`.
- Choice: `abandon` on a run that had already failed changes its code to `abandoned` and counts no second failure. The first code stays in what `collect` or `start` printed.
- Choice: the Proxmox token is read at the first call that needs it, not when the command starts. `abandon` can then still close the lease when the token cannot be had. A `start` needs it for its first look at the lock, before the run is on file, so a key command that fails costs no run.
- Choice: the text of `why` in a task may not hold a closing keyword either, because it goes into the pull request's body. Only `closes` names issues.
- Rejected: leaving `publish` as a known command that answers `not-collected`, because that reads as if a repeat could help.
- Drafted by: worker agent. Decided by: worker agent within the coordinator's brief, as a reversible default the operator may overturn.

## 2026-12-29: a run keeps its own copy of the task (agent-harness-core #236)

- Choice: `start` writes the task it read into the run's folder, and `publish` will read that copy. The check files and the pull request's text then stay the ones the run started with.
- Choice: a later round refuses a task with another id than the one that opened the pull request, because it would rewrite that pull request's title and closing lines.
- Rejected: storing the task in `store.json`, whose shape is fixed. Reading the task's own file again at `publish`.
- Drafted by: coordinator. Decided by: coordinator, as a reversible default the operator may overturn.

## 2026-12-29: the gateway says which home device it probes (agent-harness-core #236)

- Choice: the gateway's `status` holds the address and port that its probe calls, and `start` refuses with `config-invalid` when they are not the ones in the runner's config.
- Why: the runner shows from the workstation that its device is on. A gateway that calls another one, such as a device that was replaced, reads `blocked` with or without a firewall, and the check then proved nothing.
- Choice: `start` calls its own device twice, before the run is on file and again right before the gateway's probe. The second time a device that does not answer gives the run up with `probe-target`.
- Why: the reset in between takes minutes, and a device that goes off in them makes `blocked` prove nothing. The early call stays, because it costs no run.
- Choice: the config, the gateway and the runner's reading of its answer take one IPv4 address, not a name, and none of the machine itself, of a group or of everybody. With a name, the workstation could have shown that one device is on while the gateway called another.
- Choice: `start` looks at the worker's lock before the run is on file as well. A lock stays until somebody clears it on the host, and each start until then cost a failed run.
- Choice: the device has to stand in the network of the gateway's home address, and may not be the gateway, the workstation, the address of the worker's build or the first or last address there. A router on the way could be what stops the call, and `blocked` would then say nothing about the gateway's firewall. This limits which device can be used, and the home router fits.
- Rejected: IPv6 addresses, because the gateway has IPv6 off.
- Rejected: sending the runner's pair to the gateway for each probe, because the runner's key could then make the gateway call any address it likes.
- Accepted: a device that goes off in the seconds between the second call and the gateway's probe is not noticed.
- Accepted: the status answer holds a private address. It reaches the runner's memory and nothing that the runner prints or logs.
- Drafted by: coordinator. Decided by: coordinator, as a reversible default the operator may overturn.

## 2026-12-29: a machine says which files it was built from (agent-harness-core #236)

- Choice: each setup script records one hash over the repository's files it uses, the machine reports it, and `start` refuses when the checkout gives another. The lists are data, `image/gateway.files` and `image/worker.files`, and both the build and the runner read them. Without that, a merged fix to the broker's rules or the job's script was silently not in force.
- Choice: the setup scripts and `pins.env` are in the hash as well. A fix can be a setting that a script writes or a version it installs.
- Choice: another gateway refuses with `gateway-stale` and another worker with `tool-stale`, because the list of codes is fixed and has none for a worker. `sbx` gets one more word, `files`.
- Accepted: a change to a file on both lists means two rebuilds, also when it matters to one machine only. A stale worker is found only after its reset, so it counts as a failed run.
- Rejected: one hash for both machines, because a change to the job's script would then ask for a new gateway, and that one needs the credential again. Only a rule in the README, because nothing would notice when it is forgotten. The commit id in place of the hash, because every merge would then ask for a rebuild.
- Drafted by: coordinator. Decided by: coordinator for the comparison, worker agent for its form and the codes, as reversible defaults the operator may overturn.

## 2026-12-29: a job in its final check outlives a spent budget (agent-harness-core #236)

- Choice: when the budget or the deadline ended the lease and nothing was cut off, `collect` answers `still-running` until the job is done, for at most the check's time limit and the 20 minutes that the config keeps free for the steps around the agent and the check.
- Why: the agent's last answer can be the one that uses up the budget. The patch and the final check need no lease, and a `collect` in that time threw a good run away.
- Choice: the time counts from the first `collect` that saw the ended lease, and a file in the run's folder holds it. A job that hangs then waits that much longer than needed when nobody asked before. A time that cannot be read or lies in the future starts the wait again.
- Rejected: the time of the close from the gateway or a field in the store, because both shapes are fixed. Waiting without a limit, because the worker alone says whether it is done.
- Drafted by: coordinator. Decided by: coordinator for the outcome, worker agent for where the time is kept, as reversible defaults the operator may overturn.

## 2026-12-29: a task is held against the term list before the run (agent-harness-core #236)

- Choice: `start` refuses with `task-invalid` when the id, the title, the reason, the prompt, the command or a check file holds a listed term or a token of a known form. `runner.log` says that much and not the word.
- Why: the worker and the model provider get the whole task, and its title, reason and command become public later. Nothing looked at any of it before.
- Choice: each text is searched as it is and once more with one plain blank for any white space and wide letters made plain, and the listed terms are read in that form too. A term of several words would otherwise pass when a line break stands in it.
- Choice: a term list that cannot be read refuses with `config-invalid`, because a check that finds nothing would look like a clean task.
- Rejected: a look for the listed names and emails as well. The operator's git hooks do that for the pushed commit, whose message is the title, and this would be a second reader of their identity file. No git hook sees the text of the pull request, where the reason stands, so the change that adds `publish` has to look for them there itself, before it pushes. A code of its own, because the list of codes is fixed.
- Drafted by: coordinator. Decided by: coordinator for the refusal, worker agent for the log line and the code of a missing list, as reversible defaults the operator may overturn.

## 2026-12-29: the runner's key lies outside every checkout (agent-harness-core #236)

- Choice: every command refuses with `config-invalid` unless `keyFile` is a plain file outside every checkout, as the config itself has to be.
- Why: the key opens the worker as root and the gateway's four commands, and one `git add` in a checkout of a public repository could publish it. The config and the term list were held to this, and the key was not.
- Accepted: `abandon` refuses as well while the key is gone, although it could still reset the worker without it. The way out is to put the key back or to correct the config.
- Rejected: the same check for the certificate, the known hosts file and the key command. None of them is a secret, and the command may live in a checkout of its own.
- Drafted by: coordinator. Decided by: coordinator, as a reversible default the operator may overturn.

## 2026-12-29: start asks the patch gate about the commit (agent-harness-core #236)

- Choice: `start` runs the gate's look at the commit, without a patch, before the worker is touched. A stop refuses with `check-setup`, counts as no failed run and is named in `runner.log`.
- Why: a link, an attribute or a settings key in the target's commit stops the gate whatever the patch is. That came out only after the run was paid for, and once for each run.
- Rejected: a code of its own, because the list of codes is fixed. `task-invalid`, because the author of the task cannot mend it. The gate's separate process for this look, because there is no patch in it and the commit is one that was merged or that the gate has passed before.
- Drafted by: worker agent. Decided by: coordinator for the look, worker agent for the code, as reversible defaults the operator may overturn.

## 2026-12-29: a check command starts only listed files (agent-harness-core #236)

- Choice: a task's command is `bun test` with listed files or folders and three options, or `sh`, `bash`, `bun` or `pwsh -NoProfile -File` with one listed script. Every other command refuses with `task-invalid`.
- Why: with a plain `bun test` the worker could add a test file elsewhere that ends the whole run with success. The gate protects the listed files, and nothing compared the command with them.
- Rejected: a list of forbidden options and programs, because it would be as long as their manuals. Shell code in the command, because nobody can tell from it which files it runs.
- Accepted: a tool that needs another form gets a script in the target repository, which has to be merged there first.
- Drafted by: worker agent. Decided by: coordinator, as a reversible default the operator may overturn.

## 2026-12-29: an address from the network is no drift of the host (agent-harness-core #236)

- Choice: the preflight lets the network pass when `ifquery` fails only over IPv6 addresses on cards set to `inet manual`, and `ip` marks each one `dynamic` and names `kernel_ra` as its maker. Where `ip` names no maker, it stops, unless `ROUTER_CARD` in `host.env` names that card. The key is empty by default and takes one card.
- Why: a card without an address of its own takes one from a router's announcement. No file says so, and `ifquery` fails the card for it, so a host in good order could never pass.
- Rejected: turning IPv6 off on the card, because the preflight changes nothing and the host's network is not the sandbox's to change. Leaving out every card set to `manual`, because an address set by hand or a missing card would pass as well. The mark `mngtmpaddr` alone, because somebody can set that by hand, and every address from an announcement is `dynamic` too.
- Why the key: without a maker, one that somebody set by hand with a lifetime looks the same. The host cannot tell, and the operator can.
- Accepted: on the named card such an address passes, also one that is set later.
- Drafted by: worker agent. Decided by: coordinator, as a reversible default the operator may overturn.

## 2026-12-29: what counts as a proof that a hook works (agent-harness-core #236)

- Choice: a planted fault counts as caught only when the hook names the right kind of hit, not on exit code 1 alone.
- Why: `pre-commit` also ends with 1 when its library is missing or it cannot read a file. Such a hook would look proved and has searched nothing.
- Choice: the planted term is the first one that holds none of the listed names. `pre-commit` looks for names first, so a term with a name in it would never reach the search for terms.
- Choice: `commit-msg` gets the title twice, the second time without leading `#` signs and spaces. The hook skips such lines, and a commit made with `git commit-tree` keeps them.
- Choice: a hook that ends in an unknown way gives `check-setup`, which can be repeated. The one exception is `pre-commit` with exit code 1 and no known words, which gives `secret`.
- Accepted: a change to the hooks' wording stops every publish until `checks.ts` follows.
- Rejected: folders of links that leave `vale` out, because on Windows links need a right the runner may not have. A machine with `vale` beside git is refused instead.
- Drafted by: worker agent. Decided by: worker agent within the coordinator's brief, as a reversible default the operator may overturn.

## 2026-12-29: names in the body, and which term is planted (agent-harness-core #236)

- Choice: the body of a pull request goes through `pre-push` as the message of a commit in the throwaway repository. The publish tool looks for names in it only after the push, when the branch is public already. The same search has just caught a planted name in the same place.
- Rejected: reading the names and emails in `checks.ts` and searching the body there, because a second reader of the operator's list can drift from the hooks. The body in a file given to `pre-commit`, which would work as well but needs a second index for no gain.
- Choice: the terms are planted one after the other until `pre-commit` refuses one as a term. This replaces the choice above of the first term without a listed name. The hook also looks for emails, the login name and the machine name first, and it keeps the blanks around a term, so a good list could end every run with `canary-missed`.
- Rejected: a copy in `checks.ts` of everything the hook looks for before the terms, for the same reason as above.
- Accepted: with hooks that no longer find terms, a long list takes one hook run for each term before the run is refused.
- Drafted by: worker agent. Decided by: worker agent within the coordinator's brief, as a reversible default the operator may overturn.

## 2026-12-29: the hooks get their own copy of the term list (agent-harness-core #236)

- Choice: `runChecks` writes the terms without blanks around them and without hidden characters into `sandbox-terms.json` in the runner's clone, and the hooks read that file. They search letter by letter, so a term listed with a blank behind it let the bare word through in a file.
- Rejected: a refusal of such a list, because a stray blank would then stop every publish. The copy in the temporary folder, because the push runs `pre-push` again after that folder is gone.
- Accepted: a second copy of a private list lies in the state folder, outside every checkout like the first.
- Choice: only a term that `pre-commit` refuses as a name is passed over for the next one. This narrows the entry above, where a term that got through was passed over as well, although that is the fault the planted term is there to show.
- Drafted by: worker agent. Decided by: worker agent within the coordinator's brief, as a reversible default the operator may overturn.

## 2026-12-29: what a repeated publish does again (agent-harness-core #236)

- Choice: a `publish` that is repeated after the commit is on file goes on at the push. It uses the saved commit and the text in `body.md`, which is written only when the checks have passed it.
- Rejected: running the checks each time and keeping the first commit. It would see a term added to the list since then, but it takes minutes on a large change and could refuse a change whose branch is public already.
- Accepted: such a term is not looked for in a repeat. `abandon` and a new run do.
- Choice: the pinned clone is looked at once more right before the token is read, not only at the end. The checks can take minutes, and the push then starts a hook from that clone which can read the token.
- Choice: the default branch's head comes from the repository the run works on, because the pinned clone is a clone of the same one. A second question to the clone's own remote would add nothing.
- Drafted by: worker agent. Decided by: worker agent within the coordinator's brief, as a reversible default the operator may overturn.

## 2026-12-29: closing keywords are refused in the whole task (agent-harness-core #236)

- Choice: a task refuses when its check command holds a closing keyword, and also for a keyword that a line break parts from its number and for the form `GH-12`. The command goes into the pull request's text, and the publish tool reads those forms too. It would refuse them after the push, when the branch is public.
- Rejected: a search in `publish`, because the run would be paid for before anybody hears of the mistake. `publish` reads the kept task with the same rules anyway.
- Drafted by: worker agent. Decided by: worker agent within the coordinator's brief, as a reversible default the operator may overturn.

## 2026-12-29: what a task may not hold, and what a failed push says (agent-harness-core #236)

- Choice: a task also refuses for an attribution line, a session link, a replacement character or half a character in its title, reason or command, and for an issue number of more than ten digits. The publish tool refuses each of them for good, and it runs only after the push.
- Accepted: the rules are a copy of those in `tools/publish/scan.ts` and `tools/publish/cli.ts` there, and a new rule there has to be copied. What that tool reads from the machine, such as the email address of the claude CLI's account, is not looked for at the start. An address in the title is the exception, see the next entry.
- Rejected: loading the rules from the pinned clone, because `start` would then run code of another repository only to read a task.
- Choice: the title goes to the publish tool in one word with its option. Without that, a title that starts with a hyphen was refused after the push.
- Rejected: refusing such a title, which would be one more rule for a title that is fine.
- Choice: the pinned clone is looked at a third time, right before the publish tool starts. A push can take minutes, and that tool comes from the clone and asks gh for a token.
- Choice: the log gets the exit code of a failed push or the kind of failure, and never what git printed, because that can hold the address, a name or the text that was refused. The part that starts git writes the line, because `push` answers only yes or no.
- Drafted by: worker agent. Decided by: worker agent within the coordinator's brief, as a reversible default the operator may overturn.

## 2026-12-29: no email address in a title (agent-harness-core #236)

- Choice: a task refuses when its title holds an `@` with text directly before and after it, also in wide letters. The title is the message of the pushed commit, so an address in it was public before the publish tool refused it.
- Accepted: `checkout@v4` refuses too. No commit title in agent-harness-core so far would have been refused by this.
- Accepted: a listed name in a form that the hooks do not see, such as one with two blanks, is still found only after the push, and in a title it is public by then. Finding it earlier needs a second reader of the operator's list, which an entry above rejects.
- Rejected: a pattern for addresses with a dot in the domain, which misses `root@example` and would have to tell a version from a domain. Comparing with the address of the claude CLI's account, because the runner would then read that account's file.
- Rejected: the same rule for the reason and the command. That text goes out only through the publish tool, which refuses first.
- Drafted by: worker agent. Decided by: worker agent within the coordinator's brief, as a reversible default the operator may overturn.

## 2026-12-29: what else is looked for before the push (agent-harness-core #236)

- Choice: `pre-push` also searches a plain copy of the title and the text, with single blanks, plain letters and no hidden characters. This closes what the entry above accepts, and it needs no second reader of the operator's list, because the hook does the search.
- Choice: `publish` refuses with `check-setup` while a `.netrc` or `_netrc` lies in the home folder, or when git would send `origin` to another address than the target's. A test showed that git pushes with the login from such a file and never asks the runner's helper.
- Accepted: a `.netrc` that names other hosts only refuses as well, because reading it right would take a parser of its own.
- Choice: the same look also wants the clone's `pre-push` to be there and to be executable, and it is made again right before the token is read, because the checks can take minutes.
- Choice: for the fetch of `start` and for the push, git reads no settings of the user or the machine. Among them could be another address, a login, a redirect, an unchecked certificate, a hook or an SSH command, and a list of all of those would never be whole. What is lost is a proxy and a certificate of the network, which go into the runner's own clone. The gate and the hooks already ran without those settings.
- Choice: three settings and the empty helper stay on the command line against that clone's file. They name the target's whole address, because git takes the one with the longest address that fits.
- Accepted: on Windows git then goes by the certificates of Windows, because the setting for its own file stands with the machine's.
- Accepted: the look at the runner's own checkout and at the pinned clone still reads the user's settings, because one of those can be what lets git open a folder at all.
- Choice: a repeat keeps the saved commit only when the branch stands at it. This replaces the choice above to go on at the push. The reason against new checks was a branch that is public already, and that does not hold before the push.
- Choice: `publish` asks for the pull requests of the branch in every state. One that was closed after a cut-off publish was not seen, and a second one was opened.
- Accepted: a repeat before the push takes the minutes of the checks once more.
- Choice: the commit's time is in UTC, so that a public commit does not show the time zone of the operator's machine.
- Rejected: a home folder of its own for the push, because `pre-push` finds the list of names in the real one.
- Drafted by: worker agent. Decided by: worker agent within the coordinator's brief, as a reversible default the operator may overturn.

## 2026-12-29: a pull request that is closed takes no other round (agent-harness-core #236)

- Choice: `start` and `publish` refuse with `unknown-pr` when the pull request is closed or merged, and no new one is opened in its place. A branch that was deleted refuses with `head-mismatch` and is not made again.
- Rejected: a code of its own for each, because the list of codes is fixed and these two say what is wrong: the number names no pull request that takes a round, and the branch does not stand where the runner left it.
- The two refusals and their codes, above this line. Drafted by: worker agent. Decided by: coordinator for the refusals, worker agent for the codes, both as reversible defaults the operator may overturn.
- Choice: both are read before the worker is reset, together with the feedback. A GitHub that does not answer then costs no failed run.
- Choice: a later push names the commit it expects on the branch, with `--force-with-lease`. A plain push makes a branch again that was deleted after the last look. The new commit always stands on the expected one, so nothing can be overwritten.
- Choice: the number of a pull request goes into the run as soon as `publish` sees it. A repeat of a first round then opens no second one after the first was closed.
- The three choices after them: when both are read, the commit a later push expects, and the number in the run. Drafted by: worker agent. Decided by: worker agent within the coordinator's brief, as a reversible default the operator may overturn.

## 2026-12-29: how the feedback for a later round is read (agent-harness-core #236)

- Choice: the runner asks for the workflow runs of the commit, their jobs and the log of each failed job, one page at a time. A listing ends at its own count or at an empty page, and anything else is an error, also a count that changes between two pages.
- Choice: the log of a canceled job is sent too when the failed ones leave a place among the twenty, because GitHub may report a job over its time limit as canceled. That was not checked against a real answer. The text also counts how the workflow runs ended or that they have not, so a commit without a failed job does not read as a good one.
- Rejected: `gh run view --log-failed`, which gives only the failed steps but keeps the logs in a cache on the workstation. `gh api --paginate` with a filter, because no test here could run what gh does with either.
- Choice: a log that is too long or gone is named in the text and does not stop the round. Otherwise one noisy test could end every later round of a pull request.
- Choice: a long text loses its beginning. A job's failure is near the end of its log, and the newest review stands last. The reviews on earlier commits are in it too, with a word about which they are, as far as the limit leaves room.
- Accepted: the whole log of a failed job is sent, also the steps that passed.
- Choice: a required check that has not reported reads as `pending`, and with several results under one name a failure counts first. A list without the missing name would read as if all was well.
- Drafted by: worker agent. Decided by: worker agent within the coordinator's brief, as a reversible default the operator may overturn.

## 2026-12-30: start looks for listed names as well (agent-harness-core #236)

- Choice: `start` has the hooks search every text of the task for the operator's names and emails before the target repository is fetched, and refuses with `task-invalid`. This replaces what the entry on the term list rejected.
- Why: a name was found only by the checks before the push. The run was paid for by then, and the worker and the model provider had read it. The reason against it was a second reader of the operator's list, and the hooks' own search needs none.
- Accepted: a start takes some seconds longer, and it needs a pinned clone whose hooks work.
- Accepted: the login name and the machine name refuse too, because the hooks look for them, so a prompt cannot hold them as plain words.
- Rejected: a demand that the clone is current at a start, because `publish` asks for that and searches again.
- Drafted by: coordinator. Decided by: coordinator, as a reversible default the operator may overturn.

## 2026-12-30: what ends a run at publish, and when gh is asked (agent-harness-core #236)

- Choice: `patch-unreadable` leaves the run at `publishing`. The gate's process also gives it when it broke or ran out of time, and a good run was then lost for good.
- Rejected: a code of its own for a broken gate, because the answer of the gate would need a second form for one case. A repeat costs a minute at most.
- Accepted: a patch that git really cannot read stays at `publishing` until `abandon`.
- Choice: `publish` asks gh for the pull request right before the push, also on the first try, and no longer before the gate and the checks. gh needs the token, and the change was not judged again by then. The question no longer depends on a commit on file either, which a crash during the checks takes away.
- Accepted: a repeat hears only after the checks that somebody closed the pull request.
- Choice: `start --pr` refuses with `usage` before anything is read as long as nothing reads the feedback of a pull request. It used to fail after the reset and count as a failed run.
- Drafted by: coordinator. Decided by: coordinator, as a reversible default the operator may overturn.

## 2026-12-30: the feedback of a later round is at most 300 KB (agent-harness-core #236)

- Choice: the whole text keeps its last 300,000 bytes. One log still keeps 200,000. The limit was 1 MB.
- Why: all of it goes into the agent's first prompt. The beta value for a context of a million tokens is not allowed, so three failed jobs with long logs could give a prompt that the model cannot read. Every later round on that pull request would then have failed in the same way.
- Assumed: 300,000 bytes fit beside the task and the tools. Nobody has counted the tokens of a real log.
- Rejected: a smaller limit for each log, because one failed job is the usual case and the end of its log is what the agent needs.
- Drafted by: coordinator. Decided by: coordinator, as a reversible default the operator may overturn.

## 2026-12-30: what a later round says about the check before it (agent-harness-core #236)

- Choice: in a later round the text of the pull request says that the check before the round ran on the pull request's last commit. A first round still says "Before the change".
- Why: a later round starts from that commit and not from the base. The check normally passes there, so the text of the whole change claimed that its check had passed all along.
- Rejected: keeping the answer of the first round, because the store holds no field for it and the text is about the last run. Running the check on the base in every round, because that costs up to one more check limit out of the lease.
- Drafted by: coordinator. Decided by: coordinator for the outcome, worker agent for the wording, as reversible defaults the operator may overturn.

## 2026-12-30: a pull request or a repository that moved (agent-harness-core #236)

- Choice: `start --pr` refuses with `unknown-pr` when the pull request no longer goes to the default branch, or when it or its branch lies in another repository than the config's. The run would be paid for before `publish` finds the first, and nothing found the second.
- Why: GitHub answers a question about a repository that was renamed or given away with the one that it is now, so the feedback of another project could have come back, and git's push would have followed too.
- Choice: git follows no redirect from github.com, neither in the push nor in the fetch of `start`. After a rename every publish stops until the one name that `config.ts` accepts is changed there, in the runner's config and in the two files it borrows from.
- Rejected: asking for the repository's numeric id once and keeping it, because the config and the files it borrows from name it by its name.
- Drafted by: worker agent. Decided by: worker agent within the coordinator's brief, as a reversible default the operator may overturn.

## 2026-12-30: what the worker reads as the reviewer's word (agent-harness-core #236)

- Choice: each line of a log, a review or a comment in the feedback gets `| ` in front, and the first line of the text says so. The author of a review is told by number, but a log could print the heading of a review, and the worker's own code writes that log.
- Rejected: a random word in each heading, because the agent would have to compare words, and a mark in front of each line is plain to see. Leaving the logs out, because a failed job's log is the most useful part.
- Choice: `status` with a pull request number looks at the pull request first and refuses with the codes that `start` has. A success of a commit that the pull request has left says nothing about it.
- Accepted: a mark only helps an agent that heeds it. The sandbox and the patch gate hold the rest.
- Drafted by: worker agent. Decided by: worker agent within the coordinator's brief, as a reversible default the operator may overturn.

## 2026-12-30: a repeated publish keeps the pushed commit (agent-harness-core #236)

- Choice: when a commit is on file and the branch stands at another one that the round did not start from, `publish` refuses with `head-mismatch` before the gate and the checks. They used to run first and put a new commit on file, so the pushed one was forgotten and no repeat could end the run once the branch was back.
- Rejected: keeping every commit that a run ever made, because the store holds one and one is enough while nothing replaces it.
- Accepted: a branch that is deleted after the push and put back later still has that end, and so does one old answer of git about the branch right after the push. `abandon` is the way out of both.
- Drafted by: worker agent. Decided by: coordinator, as a reversible default the operator may overturn.

## 2026-12-30: whose words and runs the feedback holds (agent-harness-core #236)

- Choice: the name of a job and the place of a comment stand behind the mark, as the first line of the quoted part. The worker chooses the names of its files, and the first line of the text says that only lines without a mark are the runner's.
- Choice: logs and counts come only from workflow runs whose repository is the target and whose branch is the pull request's. GitHub finds runs by commit, and anybody can open a pull request from a fork at the same commit.
- Choice: a run of CodeQL's default setup counts when its branch reads `refs/pull/<n>/head` with the number of this pull request. GitHub's API gave that form, with the repository itself as the run's own, for this repository and for agent-harness-core on 2026-12-30.
- Not seen: what the API gives for the CodeQL run of a pull request from a fork.
- Choice: a review or comment without a readable author, text or commit is an error. It used to be left out, and the text could then say that the reviewer wrote nothing. An author that is null is an account that is gone and is left out.
- Accepted: enough reviews or comments of strangers stop the later rounds of a pull request, because a list has to be read whole before anybody's words in it count. Closing it and starting without `--pr` is the way out.
- Drafted by: worker agent. Decided by: coordinator, as a reversible default the operator may overturn.

## 2026-12-31: a listing that changes while it is read (agent-harness-core #236)

- Choice: when a listing had entries on more than one page, the first page is read once more at the end. Another count, another entry or another order there is an error. A check that is run again takes the old one off the list and puts a new one on it, so the count stayed, and the old success stood for a check that was still running.
- Accepted: a change that the first page does not show is not seen, such as a comment further back that is deleted.
- Rejected: reading the whole list twice, because a list can have ten pages, and a change after the second look would still be missed.
- Choice: every sign that can end a line does so in quoted text, and each piece gets its mark. They were taken out before, which kept a heading behind one from standing alone and glued two lines together.
- Choice: the word for how a run ended comes from a fixed list, and any other one reads as "ended in another way".
- Drafted by: worker agent. Decided by: coordinator, as a reversible default the operator may overturn.

## 2026-12-31: whose checks `status --pr` shows (agent-harness-core #236)

- Choice: a check counts for a required name only when its suite is that of a workflow run of this pull request, told as for the feedback. GitHub names the suite in both answers. A name without such a check is `pending`, also when another pull request at the same commit has reported it. This replaces the choice to take every check of the commit, because a check names no branch.
- Choice: a required name that only an app without a workflow run reported is `other`, whatever it says. Nothing in the answer tells which pull request it is about. The check that CodeQL's app adds beside its run is one of these, so it cannot be a required name that ever reads as a success here.
- Choice: `others` leaves out the checks of another pull request's workflow runs. Those of an app without a run are still counted.
- Rejected: only the names from the feedback's runs, because the list of runs does not say how a single check ended.
- Accepted: one more question to GitHub for each `status --pr`.
- Choice: `start` and `status` refuse with `head-mismatch` when GitHub names another branch for the pull request than the one on file.
- Choice: `start --pr` runs again, because the feedback is read now. This replaces the refusal with `usage` in the entry on what ends a run at publish.
- Drafted by: worker agent. Decided by: coordinator, as a reversible default the operator may overturn.

## 2026-12-31: the token for reads of a later round (agent-harness-core #236)

- Choice: `start --pr` and `status --pr` read from GitHub with the token of the publish account.
- Why: GitHub refuses a job's log without a login, also in a public repository (403, seen 2026-12-31). Any program that runs as the operator can already get that token from gh, as the runner itself does, so a second token beside it would protect very little.
- The token goes to each gh that is started for a question as a variable of that one child, and never to the worker or an agent.
- Rejected: a read-only token of its own, because it has to be made, kept and replaced, and it leaves the first one where it is.
- Accepted: a flaw in gh itself, met while it reads an answer that a stranger wrote, would meet a token that can push.
- Looked at again when the runner moves to a machine or an account without that login.
- Drafted by: coordinator. Decided by: operator.

## 2026-12-30: what a run leaves for a later look (agent-harness-core #236)

- Choice: the runner keeps the agent's event stream, its error output and the broker's lines about the run, each fetched before the worker is reset. Until now the reset wiped the first two, and the third was only in the gateway's journal without the run, the model or the cost.
- Choice: the runner asks for them only when the lease is closed. Each has 30 seconds, and the worker's files are the last, so a worker that is off or answers slowly holds up a stop or a reset for a minute and a half, and for about 105 seconds when both records are hostile and have to be written. The stream comes before the error output, because it says more.
- Choice: of a record over 32 MB the worker sends both ends. The end alone would let an agent that writes a lot hide how it began, and a refusal of the whole would let it hide everything.
- Choice: the worker ends an agent whose stream goes past 200 MB, and the run fails with `stream-full`. The client goes on when nobody reads what it says, so the record would have ended before the agent did.
- Rejected: only writing down that the record ended early, because such a run could still have counted as good.
- Choice: a job always says that it is done, also when its disk is full and it cannot write a status. The run then fails on the status, and not only when its lease ends.
- Rejected: a file that keeps some room for the status, because the run fails either way and the code would only be a nicer one.
- Choice: a record that is kept once is not replaced, and the log says how large the first copy is. The worker may still be up after a reset that failed, with changed files.
- Choice: the store has a field of its own for whether the lease of a run was opened, set right before its job starts. Without it the worker is not asked for records, because it may still hold those of the run before.
- Rejected: going by the numbers of the lease, because they are also missing when the broker was started again. Writing zeros there at the start, because `abandon` takes numbers on file for the final ones.
- Choice: whether a request cost something makes a kind of its own in the broker's list, and of too many paid ones the dearest stay. Of requests that were turned away the journal gets 4,000 lines for each lease, all kinds together, because it drops lines over 10,000 in 30 seconds, and the paid ones with them. How many more there were comes when the lease ends and before the next one opens.
- Rejected: one limit for all lines, because a worker can send any number of requests that cost nothing.
- Choice: nothing deletes old records. The README names their size, and the operator deletes them.
- Choice: hidden characters are written out as their numbers. The other files of a run lose them, but here they can be what somebody is looking for.
- Choice: the gateway gets a fifth word, `log`, without a run behind it. The runner compares the run in the answer, so nothing that the runner sends has to be read there.
- Rejected: reading the journal with the runner's key, because its user on the gateway would then need a right to all of it. Keeping the install log and the check before the change too, because both are done before the agent starts.
- Accepted: the error output has no limit on the worker's own disk. The reset clears it.
- Accepted: an agent that became root on the worker can change its records before they are fetched. The broker's lines are out of its reach.
- Accepted: the broker's list is lost when the broker starts again. The journal is on the disk, and `runner.log` says that the list was not there.
- Drafted by: worker agent. Decided by: coordinator for what is kept and for the fifth word, worker agent for the limits and forms, as reversible defaults the operator may overturn.

## 2026-12-30: patterns are out of the sandbox's reach (agent-harness-core #236)

- Choice: the patch gate refuses all of `patterns`, as it does `core/claude`. Agents are told to start a new agent system from these files, and the reviewer App alone may approve a change there, so a sentence written in the sandbox could steer later agents without a person having read it.
- Rejected: asking agent-harness-core to give the folder an owner, because its own rules leave it open on purpose.
- Cost: work on the pattern documents has to be done outside the sandbox.
- Drafted by: worker agent. Decided by: coordinator, as a reversible default the operator may overturn.

## 2026-12-31: how the worker's probe tells its own filter from the gateway's (agent-harness-core #236)

- Choice: the worker's firewall file lets calls of the broker out only from a source port of 1024 or more, and the gateway's file takes any. The probe calls the broker from port 1023, so only the worker's own filter can make it silent. Before, it called port 22 of the gateway, which the gateway's filter drops as well.
- Choice: before and after that, `start` wants the same address and port to answer a call from an ordinary source port. That shows that the address is the gateway's and that the broker listens there. When it does not answer, the code is `probe-target`.
- Accepted: a broker that ends right before the probe and is back when it is over is not noticed. systemd starts it again after two seconds. The probe makes one call with a limit of three seconds, and the kernel sends its first packet again in that time, so the gap is small. In the copy named below, a broker that ended 0.2 seconds before the probe was back in time to answer it, in six of six tries.
- Rejected: a reject on the gateway for the port that the probe calls. In a copy of the bridges in network namespaces the refusal passed the gateway's bridge and was lost at the worker's. The host keeps one table of connections for both, a refusal ends the connection there, and Proxmox drops what belongs to no known connection. The probe then said `blocked` with and without the worker's filter. A port that is open and has no listener fails in the same way.
- Rejected: a second port with a listener on the gateway, because that opens something, and the broker's port is there already.
- Why `curl`: Bun 1.3.14 takes another source port than the one it is given and does not say so.
- Not seen: any of this on a real Proxmox host. The README has a step for it before the first run.
- Drafted by: worker agent. Decided by: coordinator for what the probe has to show, worker agent for the source port, as a reversible default the operator may overturn.

## 2026-12-31: whose machine the watch may stop (agent-harness-core #236)

- Choice: the watch leaves a machine alone when its settings were read and show neither a name that `vm-build.sh` gives nor the start check. It says so each time, because the number in `host.env` is wrong then. One of the two signs is enough to be stopped, and so are settings that cannot be read.
- Rejected: asking for both signs, because a sandbox machine that lost one of them is what the watch is there for. Comparing the host's name, because a host with a new name would have no watch.
- Accepted: somebody with root on the host who takes both signs away has a machine that the watch passes over. The mail still comes.
- Drafted by: worker agent. Decided by: coordinator, as a reversible default the operator may overturn.

## 2026-12-31: what stays on a machine of its build (agent-harness-core #236)

- Choice: the builds delete the files that were put beside their scripts, and refuse a key file with a comment. Every run starts from the same snapshot, so a name in it could be read in each of them and leave in a patch in a form that no search finds.
- Why both: a deleted file can stay in free blocks of the disk, and root can read those.
- Rejected: cutting the comment off without a word, as before, because the file itself still holds it.
- Drafted by: worker agent. Decided by: coordinator, as a reversible default the operator may overturn.

## 2026-12-31: a run whose lease the broker no longer knows (agent-harness-core #236)

- Choice: `collect` fails such a run with a code of its own, `lease-lost`, and the printed line has `null` for the calls and the cost. The broker keeps a lease in memory only, so a restart during a run loses both. Before, the line said `no-model-call` and zero cents, although up to the whole budget may have been spent.
- Rejected: `gateway-down`, because that code asks for a repeat, and here a repeat finds nothing. `null` with the old code, because `no-model-call` says that nothing was called.
- This departs from the entries above that rejected a new code because the list of codes is fixed. In those cases a code on the list told the reader what was wrong and what to do next. Here each one says something false about the money or about a repeat. `stream-full` was added for a like reason.
- Rejected: reading the numbers back from the journal, because the runner's user on the gateway would then need a right to it.
- Accepted: the change of such a run is thrown away, also when it is good.
- Drafted by: worker agent. Decided by: worker agent within the coordinator's brief, as a reversible default the operator may overturn.

## 2026-12-31: a hook that refuses and does not say why (agent-harness-core #236)

- Choice: every hook that ends in an unknown way gives `check-setup`. This replaces the exception for `pre-commit` in the entry of 2026-12-29 on what counts as a proof that a hook works. `commit-msg` had one too, which that entry did not name.
- Why: `pre-commit` also ends with 1 when it cannot read something, and `commit-msg` names itself in every refusal, so a 1 without words is none. The codes `secret` and `attribution` end a run for good, so a short disturbance threw a paid run away.
- Why it is safe: `check-setup` pushes nothing either. Both hooks name a real hit, which the planted faults have just shown in the same call.
- Accepted: a hook that finds something in words nobody knows can be asked again and again. It refuses each time.
- Drafted by: worker agent. Decided by: coordinator, as a reversible default the operator may overturn.

## 2026-12-29: where the sandbox departs from the approved design (agent-harness-core #236)

The design is `docs/superpowers/specs/2026-12-22-agent-sandbox-design.md` in agent-harness-core. These choices were made while the plan was written, and no public document recorded them as decisions. The design was corrected there since, with pull request 387 of that repository.

- Choice: code writes the text of the pull request from the task and from counts. The design has a model without tools write a summary from the diff. That would be a second model call outside the budget, and a hostile diff could steer text into a public place. The reviewer reads the diff anyway.
- Choice: the coordinator's line names only changed files that exist on the default branch and counts the new ones. The design shows all changed paths. The worker chooses the name of a new file, so it could carry a message.
- Choice: when a failed rollback leaves the worker's machine locked, the next `start` refuses with `worker-locked` until a person unlocks it on the host. The design only says that the next start repeats the rollback, which it does when there is no lock. The runner's token cannot take a lock away.
- Choice: the budget of a run is in dollars, not in tokens. Reading the cache again makes up most of a long run's tokens and costs a small part of what fresh input or output does, so a count of tokens says little about the harm.
- Choice: the patch gate refuses the whole of `account/claude` and `packs` and every name that begins with a dot. The design names two folders of skills and a list of dot names. The two folders hold what agents load or run, hooks and settings among them, and a list of names misses the next tool.
- Choice: the worker's disk may have up to 60 GB, and the host's values set the size. The design says 60 GB. The disk shares a pool with other machines, and a full pool stops all of them.
- Choice: the model credential is an API key in its own workspace with a monthly limit. The design tries a subscription token first and has the key as the fallback. The provider's published terms do not settle whether one person may put a subscription token behind a broker, and a wrong guess could cost the account.
- Drafted by: coordinator. Decided by: operator for the API key, coordinator for the rest, as reversible defaults the operator may overturn.

## 2026-12-29: what a rebuild does about the credentials (agent-harness-core #236)

- Choice: after a suspected compromise the model credential is revoked and made anew before the gateway is built again. A monthly rebuild may keep it. The design asked only for the rebuild, and that would have put a stolen credential back to work.
- Rejected: a new credential every month, because the operator would have to make it each time.
- Choice: the administrator's SSH key belongs in an agent that asks for each use, or behind a passphrase. It is `root` on the gateway, so as a plain file it would open the model credential to every program of the operator and go around the password manager's prompt.
- Accepted: nothing in the code can see how that key is kept. It is also not enough alone, because the key of `root` on the host opens the gateway's disk.
- Accepted: the GitHub token is the account's general one, because the publish tool asks gh for the same one and a narrower token needs a change there. The Proxmox token has no end date. Both stand in `tools/sandbox/README.md` under "What stays open".
- Drafted by: coordinator. Decided by: coordinator, as reversible defaults the operator may overturn.

## 2026-12-30: what keeps the owner of the sandbox's files (agent-harness-core #236)

- Choice: a test fails for a path that lands in an owned one only when case is ignored, and for a path outside the plain names that the patch gate takes, which are ASCII letters, digits, dots, hyphens and underscores. GitHub and the publish tool compare paths by case. A file `tools/Sandbox/errors.tsx` had no owner, lay beside `errors.ts` in a checkout on Windows and was loaded in its place, and the look at the checkout called it clean.
- Rejected: a fold of every letter that some file system takes for another one, such as a long s for an s, because no list of them here would be whole. The paths of this repository are plain already.
- Choice: the test also fails for a file that Bun reads for owned code and that has no owner, in any folder: `package.json`, `tsconfig.json`, `jsconfig.json`, `bunfig.toml`, an `.env` file and `node_modules`. `/jsconfig.json` gets a line of its own, because no test can guard it: with one in the root that sent every import to another file, `bun test` ended with exit code 0 and ran no test, on Windows and on Linux with Bun 1.3.14. One in `tools/` changed nothing there.
- Choice: a `.gitattributes` without an owner fails the test as well. With one in `tools/` a new checkout had Windows line ends in a script of the sandbox, and `git status` called it clean. No line in CODEOWNERS, because the test runs before a merge and such a file cannot switch it off.
- Rejected: lines for the same names in other folders, because CODEOWNERS would need wildcards, which the publish tool refuses.
- Rejected: the same look each time the runner starts. The change that adds such a path fails the required check before a merge, and a checkout that is not at the head of the default branch refuses already.
- Choice: CI names the two folders with tests. One test file elsewhere, which has no owner, could end a plain `bun test` with exit code 0 before the others ran, the test above among them.
- Choice: a test holds every line of `.github/CODEOWNERS`, so a change of the owners is made in two places.
- Drafted by: worker agent. Decided by: coordinator, as a reversible default the operator may overturn.

## 2026-12-30: how a run ends after a suspected break-in (agent-harness-core #236)

- Choice: `abandon` ends it, once the disks are copied and both machines are built again. Until then no command of the runner may touch it, and `publish` never may. Without this step every later `start` refused.
- Choice: this comes before the last step of the rebuild and not after it, because `status` refuses while `store.lock` is there, and the tests that follow start a run.
- Rejected: moving the store away, because that also forgets the count of failed runs and the pull requests.
- Drafted by: worker agent. Decided by: coordinator, as a reversible default the operator may overturn.

## 2027-01-01: the cost of a request that was cut (agent-harness-core #236)

- Choice: a model request that the client left before any input count came adds to a second count in the lease. When that count reaches `maxFailures`, the lease ends with `failures`. A request that worked does not set it back.
- Why: such a request stays charged at a guess by size. A worker could leave one, send a small good one to clear its failures, and start over. With a guess that is too low by some factor, the spend could pass the whole budget by that factor. What a run can spend beyond its budget now depends on a fixed number of requests and does not grow with the budget.
- Choice: after an input count has come, a cut request is charged that input and all the output it was allowed. Before, it was the larger of the guess and the usage seen, and that can be less than the two parts together.
- Choice: a request that failed at the provider or on the way to it does not add to the second count, because an outage there is not the worker's doing. One that the end of the lease cut does not either.
- Accepted: a provider that stays silent until the client gives up does add to it, and so does an answer that only holds an error event and stays open until the client leaves. The broker sees the client leave in both cases, as it does when a worker leaves on purpose.
- Rejected: a guess of one token for each byte, because one honest cut of a large request would use up most of a usual budget.
- Measured: with a stand-in that bills one token for each byte, one tiny good request between the rounds, a budget of 100 dollars, ten failures and four requests at once, the lease ended after 12 requests that were left before any usage.
- Accepted: a run whose client gives up on that many requests over its whole length ends early, also when it did nothing wrong.
- Not proven: how the guess compares with a real bill, and whether the provider bills a request whose client left.
- Drafted by: coordinator. Decided by: coordinator, as a reversible default the operator may overturn.

## 2027-01-01: fields with one plain value hold nothing else (agent-harness-core #236)

- Choice: every listed field of a message, a block, a tool, a source or an inner object has to hold text, except `is_error`, which is yes or no, and those that `tools/sandbox/broker/rules.ts` names as holding an object or a list. So a name that is added to the lists later is strict until somebody says otherwise. `null` passes only where the provider's docs allow it, in `user_id` and `effort`.
- Rejected: a list of the allowed words for `role`, `effort`, `ttl` and the type of `thinking`. A new word from Claude Code would then end a run, and the provider checks the words itself.
- Drafted by: worker agent. Decided by: worker agent within the coordinator's brief, as a reversible default the operator may overturn.

## 2027-01-01: git attributes of the workstation, and a file that moves under a run (agent-harness-core #236)

- Choice: the `git archive` for the worker and every git of the gate get an empty file of attributes for the user and none of the machine. git reads both without any settings file. In a test, two lines in the user's file gave the worker one file with Windows line ends and left another one out. A third line changed the size that the gate measures.
- Rejected: the same for the checks before the push, because the hooks read whole blobs and lists of names, which no attribute changes. The look at the runner's own checkout and at the pinned clone keeps the user's attributes, because those also wrote the files there.
- Choice: the README says that a move into a refused folder on the default branch needs a look at open runs and sandbox pull requests first. In a trial, git's merge put an edit of the old path into the moved file.
- Rejected: a trial merge with the default branch before the push. It does not see a move that comes between the push and the merge.
- Choice: `publish` also looks for a `.netrc` or `_netrc` in the folder that `HOMEDRIVE` and `HOMEPATH` name. In a trial without `HOME`, Git for Windows took that folder before the user's own.
- Rejected: a `HOME` of the runner's choosing for the push, because it changes what the `pre-push` hook gets, and the look for the file has to stay anyway.
- Drafted by: worker agent. Decided by: coordinator for the README and the folder, worker agent within the coordinator's brief for the rest, as reversible defaults the operator may overturn.

## 2027-01-02: what a hostile worker can leave on the host (agent-harness-core #236)

- Choice: a second table, of the family `arp`, drops what ARP brings in for the host from the sandbox bridge, the sandbox cards and their firewall bridges. Before, each question with a made-up sender left an entry in the neighbor table, which the whole host shares.
- Choice: both tables name the cards too and not only the bridges. A bridge hands a frame for the address 01:80:c2:00:00:0e to the host as if it had come in over the card. With the bridges alone such a question still left its entry, and a ping of this kind reached the host's own IP.
- Choice: `bridge-ageing 0` on the sandbox bridge, so it remembers no sender. Proxmox's code copies the value to each firewall bridge that leads there, and the watch looks at it on every running card. Made-up senders were remembered without a limit before.
- Rejected: a table of the family `bridge` that lets a card use only a few senders. Such a set fills up in a hostile run and would have to empty again before the next one. By the kernel's code a frame for the address above is remembered without passing that table.
- Accepted: a bridge without that memory sends every frame to all its ports. Here each has two. By its code the kernel also cleans up such a bridge every 10 milliseconds, over a handful of entries. The gateway's home card keeps what the home bridge does, because changing that bridge would touch the home network.
- Drafted by: worker agent. Decided by: worker agent within the coordinator's brief, as a reversible default the operator may overturn.

## 2027-01-02: a settings folder that hangs (agent-harness-core #236)

- Choice: the commands of the watch run through `limited`, which ends `timeout` itself when the command does not end, and passes the output through a file in `/run`.
- Why: a process that asked `/etc/pve` cannot be killed while the service behind it has the question and does not answer. `timeout` waits for it, and so does a pipe that it holds. With a limit alone the look stood still on a folder made for this, and no mail went out.
- Choice: `limited` removes the files of an older call first and ends with 125 when it cannot remove, write or read them. Before, a command that did not run because its file could not be opened handed on the words of an older one, and ended with 1, which `test -e` also says for a file that is missing.
- Choice: the firewall's state, the first rule of each table and the state of a machine count only when their command ended well.
- Rejected: a new folder for each call, because it needs one more command that can fail and has to be cleaned up as well.
- Rejected: a limit for the whole look and a second unit that mails, because the first check that hangs would then keep the others from being made.
- Accepted: the process stays behind until the folder answers, and systemd waits some time for it after the look. The stop of the machines reads the same folder and can fail. The mail says so then.
- Drafted by: worker agent. Decided by: worker agent within the coordinator's brief, as a reversible default the operator may overturn.

## 2027-01-02: what a long conversation and a stopped answer need (agent-harness-core #236)

- Choice: `cache_control` on a `tool_use` block and the beta value `fallback-credit-2026-06-01` are on the broker's lists. Without them it refused the request with which Claude Code compacts a long conversation, and every request of Opus and Sonnet after an answer that the provider's safety check stopped. A run could end with exit code 1 for either.
- Why it is safe: the provider's page on prompt caching allows the first. By its pages on fallback credit the second only adds fields to a stopped answer, one of them a token, and a retry that sends the token back is billed with less. The rules refuse the token, so there is no credit. With one, the real bill should be smaller than the broker's count. One case is open: for a cache written for an hour the pricing page does not say who pays the difference, so this has to be settled before the rules ever let the token in. The pages name no effect on tools or on where data goes, and the request still names the model.
- Choice: the field `fallback_credit_token` stays refused, because Claude Code 2.1.358 never sent it. Tried were stopped answers with a token, with `null` and without the field, empty ones and ones with some text, a second stop with the move to an older model, and a stopped summary.
- Rejected: automatic compaction switched off in `claude.env`. A run whose conversation no longer fits would then end, and a stopped answer would still end one.
- Rejected: the newer beta value `fallback-credit-2026-07-01`, the values for a fallback on the provider's side and the field `fallbacks`. Claude Code sent none of them, and with the last one the provider would pick another model.
- Rejected: the older models that Claude Code asks for after a second stopped answer in a run. They have prices of their own and nobody has asked for them. Such a run ends with exit code 1.
- Measured: 24 runs and 107 requests of real Claude Code on three models, against a local stand-in with the real rules. Only the two requests for an older model were refused.
- Not proven: what the real provider does with these requests.
- Drafted by: worker agent. Decided by: coordinator, as a reversible default the operator may overturn.
