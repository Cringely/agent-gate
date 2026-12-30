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

- Choice: `core/claude/hooks` joins the trees that the patch gate refuses.
- Why: the push runs `pre-push` from the pinned clone's copy of that folder, with the GitHub token in its environment. A hook that a worker wrote would run there after its merge, and the planted faults would not show an added side effect.
- Rejected: resting on the code-owner merge alone, because that is one person reading one diff.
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

## 2026-12-29: a worker is finished once, and the runner gets its right to it last (agent-harness-core #236)

- Choice: `vm-finish.sh` refuses a worker that has the snapshot `clean`. It sets the runner's right after the snapshot, and `api-token.sh` sets that right only on a worker that has the snapshot.
- Why: a finish that fails deletes the worker's firewall file. The runner must have no right to start a worker in that state.
- Rejected: taking the right away at the start of a second finish, because that adds a step that can fail. Putting the old firewall file back when the compiler warns, because the cards have been set again by then and nobody has checked the two together.
- Accepted: a change to a finished worker's cards or firewall file means a new build.
- Drafted by: task worker. Decided by: task worker within the coordinator's brief, as a reversible default the coordinator or operator may overturn.

## 2026-12-29: the runner's config is held to more than the plan lists (agent-harness-core #236)

- Choice: beside the plan's rules, `config.ts` refuses a Proxmox address with a login, path or query, a host that begins with a hyphen, a path with a double quote, a token id that holds `=`, and hidden characters anywhere. A wrong config gives the code `config-invalid` and does not say which key.
- Why: these values end up in a request that carries the token, in an ssh config and on a command line. The refusal type carries a code only, so that no private value can reach the coordinator.
- Accepted: the operator has to compare a refused file with `config.example.json` by hand.
- Rejected: a list of the known effort levels, because the pinned client's list was not read here. Any lowercase word passes. An upper limit for `maxDiffBytes`, because the file that owns it already has one.
- Drafted by: worker agent. Decided by: worker agent within the coordinator's brief, as a reversible default the operator may overturn.

## 2026-12-29: the runner's store is checked field by field (agent-harness-core #236)

- Choice: `store.ts` refuses a store whose content is not exactly what the runner writes, on reading and before writing. A branch must have the form `sandbox/<task>-<run>`, and a stored run may not have the state `none`.
- Why: `start` goes ahead when it finds no run, so a damaged file read leniently could start a second run. `publish` pushes to the branch the store names.
- Accepted: after a change to the record, an old store refuses. The operator finishes or abandons the run first, or deletes the file and loses the pull requests in it.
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
- Choice: the config refuses `%`, `$` and a backtick in the four paths that go into the ssh config.
- Rejected: passing ssh's stderr on without hidden characters, because the worker can write to it and a crash would print it where a model reads. Escaping the three characters, because ssh has no escape for a variable in a path.
- Drafted by: worker agent. Decided by: worker agent within the coordinator's brief, as a reversible default the operator may overturn.

## 2026-12-29: how the runner's commands end (agent-harness-core #236)

- Choice: `collect` exits with 2 when the run it collected failed, although the command itself did its work. A script that looks only at the exit code must not take a failed run for a good one.
- Choice: `abandon` ends with an error when the worker could not be reset, after it has marked the run as failed. The line would otherwise read as done while the worker still holds the run.
- Choice: `abandon` on a run that had already failed changes its code to `abandoned` and counts no second failure. The first code stays in what `collect` or `start` printed.
- Choice: the Proxmox token is read at the first call that needs it, not when the command starts. `abandon` can then still close the lease when the token cannot be had. The price is that a `start` whose key command fails counts as a failed run.
- Choice: the text of `why` in a task may not hold a closing keyword either, because it goes into the pull request's body. Only `closes` names issues.
- Rejected: leaving `publish` as a known command that answers `not-collected`, because that reads as if a repeat could help.
- Drafted by: worker agent. Decided by: worker agent within the coordinator's brief, as a reversible default the operator may overturn.

## 2026-12-29: a run keeps its own copy of the task (agent-harness-core #236)

- Choice: `start` writes the task it read into the run's folder, and `publish` will read that copy. The check files and the pull request's text then stay the ones the run started with.
- Choice: a later round refuses a task with another id than the one that opened the pull request, because it would rewrite that pull request's title and closing lines.
- Rejected: storing the task in `store.json`, whose shape is fixed. Reading the task's own file again at `publish`.
- Drafted by: coordinator. Decided by: coordinator, as a reversible default the operator may overturn.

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

## 2026-12-29: a pull request that is closed takes no other round (agent-harness-core #236)

- Choice: `start` and `publish` refuse with `unknown-pr` when the pull request is closed or merged, and no new one is opened in its place. A branch that was deleted refuses with `head-mismatch` and is not made again.
- Rejected: a code of its own for each, because the list of codes is fixed and these two say what is wrong: the number names no pull request that takes a round, and the branch does not stand where the runner left it.
- Drafted by: worker agent. Decided by: coordinator for the refusals, worker agent for the codes, both as reversible defaults the operator may overturn.
- Choice: both are read before the worker is reset, together with the feedback. A GitHub that does not answer then costs no failed run.
- Choice: a later push names the commit it expects on the branch, with `--force-with-lease`. A plain push makes a branch again that was deleted after the last look. The new commit always stands on the expected one, so nothing can be overwritten.
- Choice: the number of a pull request goes into the run as soon as `publish` sees it. A repeat of a first round then opens no second one after the first was closed.
- Drafted by: worker agent. Decided by: worker agent within the coordinator's brief, as a reversible default the operator may overturn.

## 2026-12-29: how the feedback for a later round is read (agent-harness-core #236)

- Choice: the runner asks for the workflow runs of the commit, their jobs and the log of each failed job, one page at a time. A listing ends at its own count or at an empty page, and anything else is an error, also a count that changes between two pages.
- Choice: the log of a canceled job is sent too when the failed ones leave a place among the twenty, because GitHub may report a job over its time limit as canceled. That was not checked against a real answer. The text also counts how the workflow runs ended or that they have not, so a commit without a failed job does not read as a good one.
- Rejected: `gh run view --log-failed`, which gives only the failed steps but keeps the logs in a cache on the workstation. `gh api --paginate` with a filter, because no test here could run what gh does with either.
- Choice: a log that is too long or gone is named in the text and does not stop the round. Otherwise one noisy test could end every later round of a pull request.
- Choice: a long text loses its beginning. A job's failure is near the end of its log, and the newest review stands last. Every review is in it, also those on earlier commits, with a word about which it is.
- Accepted: the whole log of a failed job is sent, also the steps that passed.
- Choice: a required check that has not reported reads as `pending`, and with several results under one name a failure counts first. A list without the missing name would read as if all was well.
- Drafted by: worker agent. Decided by: worker agent within the coordinator's brief, as a reversible default the operator may overturn.
