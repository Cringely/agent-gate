# Sandbox

For running an unattended agent in a virtual machine that holds no credential and reaches only a model broker. **It is not usable yet.** The runner can start a run, collect its result, publish it and start a later round on its pull request, but it has only met local stand-ins, and no machine has been built on a host.

What is here now:

- `capture/` records what Claude Code sends, so that the broker's rules can be written from it. `capture/shape.json` is the merged result of the runs below, made with `capture/merge.ts`.
- `image/claude.env` and `image/claude.args` are the environment and flags that the capture and the worker image share.
- `broker/` is the model broker: its rules, the lease and the server. See "Broker rules", "Broker lease" and "Broker server".
- `gate/` judges the patch a worker returns. See "Patch gate" below.
- `image/worker-setup.sh` builds the worker, and `image/sbx` runs a job on it. See "The worker image".
- `image/gateway-setup.sh` builds the gateway. See "The gateway image".
- `host/` prepares the Proxmox host's network and machines and watches them. See "The host scripts".
- `cli.ts` and `runner.ts` are the runner's commands. See "Run a task".
- `guard.ts`, `proc.ts` and `config.ts` hold what the runner checks first. See "The runner's config".
- `states.ts`, `store.ts`, `verdict.ts` and `line.ts` hold what the runner decides, remembers and prints. See "The runner's store".
- `proxmox.ts` rolls the worker's machine back, starts it and stops it. See "The Proxmox client".
- `remote.ts` sends the gateway and the worker their commands over SSH. See "SSH to the machines".
- `checks.ts` runs the git hooks and a few checks of its own on a change before it is pushed. See "Checks before the push".
- `publish.ts` turns a collected run into a pull request. See "Publish".
- `feedback.ts` reads what a later round starts with, and how the checks of a pull request stand. See "Later rounds".
- `codes.ts`, `errors.ts` and `json.ts` are shared by the later parts.
- `fakes.ts` holds local stand-ins for outside services, for tests.

## The worker image

`worker-setup.sh <api-key | subscription>` turns a fresh Ubuntu 24.04 machine into the worker and shuts it down. Its first lines say which three files to put beside it. It checks every download against `pins.env`, and stops when the processor offers virtualization or lacks AVX2. The pinned git is the one the pinned Ubuntu image holds, so a new image can need a new git pin.

`sbx` is the only thing the runner calls on the worker: `put`, `start`, `done`, `get` and `probe`. A job runs the task's check on the untouched files, installs the harness, runs the agent as one user, takes the patch, puts the check files back and runs the check as another user.

`image/job.test.ts` runs whole jobs with a stand-in for Claude Code. It adds users and writes to system folders, so it runs only on a GitHub runner, or as root with `SANDBOX_JOB_TEST=1` on a Linux machine you can throw away.

## The gateway image

`gateway-setup.sh <api-key | subscription>` turns a fresh Ubuntu 24.04 machine into the gateway and shuts it down. Its first lines say which three files to put beside it. Near the end it switches SSH to the final settings and prints `LOGIN needed now`. Log in as root from a second session within five minutes, or it puts the old settings back and stops.

After the build, `root` can log in only with the administrator's key and `gate` only with the runner's, both only from the workstation. `gate` can start `broker/gatectl.ts` and forward to port 22 of the worker, and nothing else.

The provider's credential is not part of the build. `broker.service` fails and tries again every two seconds until it is there. Put it in from PowerShell 7.4 or later, once the finished gateway runs. The value only passes through a pipe:

```powershell
op read --no-newline <reference> | ssh <gateway-admin> 'install -m 0400 -o broker -g broker /dev/stdin /etc/sandbox-broker/credential && systemctl restart broker'
```

Then wait a few seconds and check that `systemctl is-active broker` on the gateway says `active`. The line above succeeds even when the value is wrong or empty.

## Run a task

The runner has only met local stand-ins so far. Start it from an empty folder, with a clean checkout of this repository that stands at the head of the default branch:

```bash
bun --cwd <empty folder> <checkout>/tools/sandbox/cli.ts <command> --config <absolute path>
```

| Command | What it does |
|---|---|
| `start --task <id>` | Resets the worker and gives it the task in `<stateDir>/tasks/<id>.json`. `--pr <n>` is for a later round on a pull request that the runner opened. See "Later rounds" |
| `collect` | Takes the result of a finished job, judges it and resets the worker. While the lease is open it refuses with `still-running` until then, and once the lease has ended it collects an unfinished job as failed |
| `status` | Says how the run stands. `--pr <n>` adds how the checks of that pull request stand. See "Later rounds" |
| `publish` | Checks the change of a collected run, pushes it and opens or edits its pull request. See "Publish" |
| `abandon` | Closes the lease, resets the worker and gives the run up. Repeat it if it fails or its line does not say `"lease":"closed"` |
| `clear-failures` | Lets `start` go on after too many failed runs in a row. It needs the operator's OK each time |

Each command prints one JSON line and nothing else. It exits with 0 when done, 2 when refused and 1 for anything else. A `collect` whose run failed also exits with 2. `"resetOk":false` means that the worker was not put back, and the next `start` does that first. The files of a run and `runner.log` lie in `<stateDir>/runs/<run>/`, but an error before a new run is on file goes to the log of the run before it, or to `<stateDir>/runner.log` when there is none. Except for `task.json`, the task as `start` read it, and `body.md`, the text of the pull request, they hold what the agent wrote or what GitHub gave for a later round, so they are for the operator and never for the coordinator.

A task file holds `id`, `title`, `why`, `prompt`, `check` with `command` and `files`, and `closes`, a list of issue numbers. All of it may become public. A closing keyword with an issue such as `fixes #12`, an attribution line, a link to a Claude Code session or a replacement character refuses in the title, the reason and the command, and so does an issue number of more than ten digits. An email address in the title refuses as well, because the title becomes the message of the pushed commit. Any `@` with text directly before and after it counts as one, also in wide letters, so write `checkout v4` and not `checkout@v4`. A bracket, a quote or a backtick is text here too, so `(@types/node)` refuses. The answer is `task-invalid` and does not say which. List the check file and every helper it imports in `files`, and write a path in `command` with `./` in front, because `bun test a.test.ts` also runs `x/a.test.ts`. Exit code 0 of a check is weak evidence, because the check loads code that the agent wrote and that code can end it early.

## The runner's config

One JSON file in the operator's private folder, outside every checkout. Copy `config.example.json` and replace every `<placeholder>` and the example `vmid`, which must be the worker's. Every key is required and an unknown one refuses. A file with a mistake refuses with `config-invalid` and does not say where. `credentialKind` must name the kind that the gateway and the worker were built with, the argument of their setup scripts. Changing it here changes neither machine.

The git identity, the pinned clone, the term list, the diff limit, the required checks and the reviewer's bot id are not in it. They are read from `config.json` in `publishHome`, which belongs to the publish tool, and from the hub config that file names.

## The runner's store

`store.json` in `stateDir` holds the current run, the number of failed runs in a row and the pull requests that runs opened. The folder has to exist, and a missing file counts as an empty store.

- `store.lock` beside it is there while a command runs. A crash leaves it, and every later command then refuses with `locked`. Delete it only after checking that no runner is alive.
- A store file with a mistake refuses with `internal` and is left alone. Deleting it forgets the run, the failure count and the pull requests, so a later round on one of those is no longer possible.

## The Proxmox client

`proxmox.ts` talks to the Proxmox API with the token that `host/api-token.sh` makes, and needs no right beyond it. It has only met the stand-in in `fakes.ts`.

- `worker-locked` means that something on the host holds the machine. A rollback that failed leaves such a lock, and every later start then refuses. The token cannot clear it. Look at the task on the host first, then run `qm unlock <number>` there.
- `caFile` holds the authority behind the host's certificate. The address in `url` has to be one that the certificate names.

## SSH to the machines

`remote.ts` starts the ssh program of the config with a config file of its own, `ssh_config` in `stateDir`, which it writes again before each command. It has not met a real machine.

- The file in `knownHostsFile` has to list the two machines as `sandbox-gateway` and `sandbox-worker`, not by address. A machine with another key or none there is refused.
- `ssh.worker` has to be the worker's address as the gateway's setup got it, because the gateway forwards to that one only.
- `gateway-down` and `worker-down` say which machine gave no usable answer, and the log gets no word of what it said. To see more, run `<ssh program> -F <stateDir>/ssh_config sandbox-gateway status` by hand. The way to the worker leads through the gateway, so with the gateway down the worker is down too.

## Checks before the push

`checks.ts` makes the commit from the gate's tree and holds it against the `pre-commit`, `commit-msg` and `pre-push` hooks of the operator's clone of agent-harness-core. `publish` calls it, and it has run only on made-up repositories.

- Each run first plants a token, a name, a term and a session line in a throwaway repository. A hook that lets one through gives `canary-missed`, and so does one that refuses for another reason.
- The operator's identity file has to list at least one name, and the term list at least one term that holds no listed name or email and neither the login name nor the machine name. A term that `pre-commit` refuses as a name is passed over, and the next one is planted. When the first other term gets through, or there is none, nothing is published.
- The hooks read a copy of the term list, `sandbox-terms.json` in the runner's clone, which each run writes again. In it the terms have no blanks around them and no hidden characters, because the hooks would look for those too and miss the bare word. The copy is as private as the list.
- `vale` may not lie in the same folder as git or the shell, because `pre-commit` would then start it on the worker's text. That gives `check-setup`.
- A listed name or email in the body gives `identity`, and so does the login name or the machine name. `pre-push` reads the body as the message of a commit in the throwaway repository, where the same search was proved. The publish tool looks for names as well, but only after the push.
- `fixtures/hooks/` holds copies of the hooks for the tests. When a hook's wording changes, the words in `checks.ts` that tell the refusals apart have to follow, or every run ends with `canary-missed`.

## Publish

`publish` works on a collected run. It has only met stand-ins for gh, the publish tool and GitHub.

It runs the patch gate and the checks, pushes the commit to the run's own branch and calls the publish tool of the pinned clone with `pr create` or `pr edit`. The title, the text and the closing lines come from the task that `start` kept, together with counts of files. The title is also the message of the pushed commit, so it is public as soon as the push is done. The agent's report goes nowhere.

- The pinned clone has to be clean and at the head of `master` in agent-harness-core, or `publish` refuses with `tool-stale` and changes nothing. After each merge there, move the clone first.
- `publishHome` has to be the folder that the publish tool itself uses, with its `work` folder in it. gh has to be on `PATH` and hold a token of the account in `ghUser`. `publish` reads the token only after the gate and the checks have passed.
- A change that the gate refuses, or the checks refuse for what is in it, ends the run as failed. After any other refusal the run stays at `publishing`. Repeat `publish` once the cause is gone. Give a run up with `abandon`. It leaves a branch that was pushed, and its pull request, on GitHub, so close and delete them by hand.
- A repeat uses the commit and the text that passed the checks before, without running them again. So a term that was added to the list since then is not looked for. To have it looked for, use `abandon` and start again.
- `push-failed` does not say why, and `runner.log` gets only git's exit code, or `timeout`, `output` or `spawn` when git was cut off or never started. Someone else's commit on the branch and a refusal by `pre-push` both end with 1. A login that was refused ends with 128, and so does a connection that failed.
- `publish-failed` comes every time, with the branch pushed already, when the title or the text holds something that only the publish tool finds. In both that is a listed name, the login name or the machine name in a form that the hooks do not see, such as one written with two blanks, with a no-break space or in wide letters. In a title it is public by then. The text is not, because only the publish tool sends it. There it can also be such a name broken over two lines, a listed email address in wide letters, or the email address of the claude CLI's account. `start` does not know these names and does not look for addresses in the reason or the command, so keep both out of a task. The way out is `abandon` and a new run.
- `tool-moved` or `head-mismatch` can come after the pull request was opened. Look at it before the repeat.
- `unknown-pr` means that the run's pull request was closed or merged. No new one is opened in its place. The run stays at `publishing`, so end it with `abandon`, or open the pull request again and repeat `publish`.

## Later rounds

`start --task <id> --pr <n>` starts from the head of a pull request that the runner opened, with the task that opened it. `prompt` and the other fields of the task file may change in between, `id` may not. gh and GitHub have only been stand-ins so far.

- The worker gets the logs of the failed and canceled jobs on that commit, how many of its workflow runs ended in which way or have not ended, and the comments and reviews of the reviewer's account. That account is told by its number in the hub config, and every other one is left out. The same text is `feedback.txt` in the run's folder.
- A log keeps its last 200,000 bytes and the whole text its last 1 MB, with the newest review at the end. The text says where something is missing, also for a log over 16 MB, a log that could not be read and jobs after the twentieth, where failed ones go first. A list from GitHub that cannot be read to its end stops the start with `internal`.
- A closed or merged pull request gives `unknown-pr`, and so does one that no run opened. A branch that was deleted, or that somebody else pushed to, gives `head-mismatch`. All of this is read before the worker is reset, so it is no failed run. `publish` looks again before it pushes, and its push goes only onto the commit that the round started from.
- An `abandon` after the push of a later round leaves the new commit on the branch, while the store still holds the one before. Every further round of that pull request then gives `head-mismatch`. To keep the pull request, repeat `publish` until it is done. After an `abandon`, close it by hand and start the task without `--pr`.
- `status --pr <n>` puts the required checks in `checks` and the number of all others in `others`, for the commit in `head`, the last one that a finished `publish` left there. The rest of the line is about the current run, which can belong to another pull request. A required check that has not reported yet reads as `pending`. With several results under one name the worst one counts. Commit statuses of the older kind are neither read nor counted.

## The host scripts

Everything in `host/` is for the Proxmox host. The files hold names such as `@WORKER_ID@` and do not work as they are. Copy `host/host.env.example` to a folder outside every checkout, put the real values in, and run `bun tools/sandbox/host/render.ts <host.env> <new folder>`. The result names the host, so it stays out of every repository.

`preflight.sh` goes to the host on stdin and writes nothing there. The others need the whole rendered folder at `/root/sandbox`, with the administrator's public key beside them as `admin.pub`. Start them with `bash`. Each one's first lines say what it does. The order is `net-up.sh`, then for each machine `vm-build.sh`, its setup script from `image/` and `vm-finish.sh`, then `api-token.sh`, `host-watch.sh start-gateway` and `host-watch.sh timer-on`.

They print `OK` or `STOP` and no name or address of the host, except that `preflight.sh` gives the numbers of guests to restart and `api-token.sh` ends with the token's rights. What Proxmox itself printed is in `host.log` in that folder. `host-watch.sh` compares the machines' firewall files and the host's own rule with the rendered ones, so a change has to be made in both places. After a render with another machine number or bridge, run `net-down.sh` and `net-up.sh` again. `vm-finish.sh` refuses a worker that it finished before, so to change one, destroy it and build it again.

## Run a capture

A capture runs a real Claude Code binary against a local server, inside a network namespace with no route out, with a dummy credential. It needs Linux, root, `/usr/local/bin/bun`, `ip`, `runuser`, `pkill` and `strace`.

```bash
sudo <checkout>/tools/sandbox/capture/run.sh <claude binary> <model> <out dir> <scenario> ANTHROPIC_AUTH_TOKEN [home to copy] [work folder to copy]
```

The fifth argument names the variable that holds the dummy.

- Give every path in full, because the script changes folder part way. It refuses one that does not start with `/`.
- The script runs Claude Code as the user `capture`. If there is none, it creates a system user of that name without a home or a login shell. That user must be able to read the checkout, the binary, bun and the folder you start from.
- The out dir must not exist yet. The script makes it.
- Run one at a time. Two would use the same network namespace.
- The turn limit is 6. `sudo TURNS=1 ...` changes it.

| Scenario | What the server answers |
|---|---|
| `bash` | A Bash call, then text |
| `subagent` | A call of the agent tool, then text |
| `subagent-fable` | The same, asking for the `fable` model |
| `subagent-payload` | The same with worktree isolation, which agent-harness-core's own hooks demand |
| `websearch` | A WebSearch call, then text |
| `count-missing` | As `bash`, with 404 on `count_tokens` |
| `status-400`, `status-401`, `status-403`, `status-429`, `status-529` | That status every time, with `x-should-retry: false` |

The out dir gets `shape.json`, `claude.jsonl`, `claude.err` and `exit`. Its `requests` folder gets `<n>.json` for each request, `<n>.body` with the body exactly as sent, and `connect.log`. `shape.json` holds endpoints, names, model ids, beta values and type strings, never message text or the value of any other header. Treat the whole out dir as private and keep it out of every repository: the requests hold a system prompt, and nothing has checked the shape yet.

## Merge the shapes

```bash
bun tools/sandbox/capture/merge.ts <term list> <out dir>/shape.json... > <new file> && mv <new file> tools/sandbox/capture/shape.json
```

The committed `shape.json` comes only from this command. That is a rule, not something enforced. A test fails only on a hand edit that breaks the form or adds a character outside printable ASCII. The command refuses a string that is not printable ASCII and holds every string of the merged shape against the operator's term list, a file of the form `{"terms": ["..."]}` that lies outside every git checkout and is named by its full path. If a string is refused or holds a term, or the list or a shape cannot be used, it prints no shape and exits with 1. Never redirect it straight onto `shape.json`, because a refusal would leave that file empty.

## What the capture showed

Claude Code 2.1.358 on Linux x64, 2026-12-29, a dummy credential, 18 runs, 34 requests: Opus 5.6, Sonnet 5.6, Haiku 5.5, a turn limit of 1, every scenario above, and two runs with the agent-harness-core payload installed.

- **Endpoint:** only `POST /v1/messages?beta=true`. `count_tokens` was never called.
- **Credential:** `ANTHROPIC_AUTH_TOKEN` and `CLAUDE_CODE_OAUTH_TOKEN` are sent as `authorization`, `ANTHROPIC_API_KEY` as `x-api-key`.
- **Beta values:** the same three for every model. `CLAUDE_CODE_OAUTH_TOKEN` adds `oauth-2025-04-20`, and one more tool, `RemoteTrigger`.
- **Tools:** none that the provider runs. WebSearch was not in the list, and asking for it sent no such tool.
- **Roles:** `user`, `assistant` and also `system` inside `messages`. A role check that forgets the last one would refuse every request.
- **Refusals:** 401, 403, 429 and 529 end the run after one request when the answer says not to retry. 400 costs one more request. All of them exit 1.
- **Turn limit:** a run stopped by it exits 1.
- **Subagents:** they send `x-claude-code-agent-id`. The `fable` alias asks for a Fable model by default, so `claude.env` points it at Opus.
- **Payload:** neither the main agent nor a subagent sent a new field, header or beta value. Something in it looks up a name through DNS, and the lookup failed.
- **Identifiers:** `metadata.user_id` holds a device id, a session id, an account id and the entry point. The account id is empty with a dummy.

Not seen, because the scripted answers never cause them: thinking blocks sent back, images, documents, and a conversation long enough to be compacted. Every run used the default effort, `medium`.

## Credential test

2026-12-29, Claude Code 2.1.358 on Linux x64, Sonnet 5.6, an API key of a service account in its own workspace. The client ran in a network namespace whose only route led to a small forwarder, which put the key in place of the dummy. The forwarder was a throwaway script and is not in this repository.

- **It works behind a forwarder:** three runs ended with exit code 0, each with a Bash call that wrote a file and one that read it. A direct request from the namespace to the provider failed.
- **The key is not in the client:** a search for part of the key found nothing in the client's files and output, or in the environment, arguments and memory of its processes. The same search found the dummy in the client's memory and the key in the forwarder's.
- **It can be revoked:** the provider answered 401 at the first request after the key was disabled in the Console, at most 12 seconds after the operator reported it. The exact delay was not measured.

A subscription token was not tried.

## Broker rules

`broker/rules.ts` decides whether one request may go to the model provider, and `broker/rules.json` holds the lists it goes by. Anything not listed is refused.

The names come from `capture/shape.json`. `broker/rules.test.ts` lists the few that no capture could show and that were only read in the provider's docs. For a new Claude Code release, run the captures again, merge the shapes and let that test say what is missing. Never add a tool that the provider runs.

Pictures and documents are not on the lists. No capture sent one, and a small file can cost many times what the broker expects from its size. So a task that makes the agent read a picture or a PDF ends in a refusal: the broker refuses the request that carries it, Claude Code stops there, and `collect` normally says `job-unfinished` with at least one in `refused`. Keep such files out of a task.

The worker must hold its dummy in `ANTHROPIC_AUTH_TOKEN`. With `CLAUDE_CODE_OAUTH_TOKEN` the client sends the OAuth beta itself, and the rules refuse that. Only an API key has been tried against the real provider, so this may still change for a subscription.

## Broker lease

`broker/lease.ts` is one run's permission to use the model. The runner opens it with a time limit, a budget, a limit on requests at once and a limit on failures in a row. It sits in memory only, so a restart leaves it closed.

- A request gets a ticket, and the most it could cost is held until the ticket is settled. While spent plus held has reached the budget, the next request is told to wait. The most it could cost is a guess by size, so when it is too low, all the requests running at once can pass the budget together.
- A lease that ends cuts its running requests. What they cost still counts.
- Only a model request that worked sets the count of failures back to zero. A count of tokens, which is free, does not.
- `cutOff` in the status says that work was still going on or still wanted when the lease ended.

## Broker server

`broker/main.ts` runs the broker on the gateway. No gateway has been built on a real host yet, and the broker has only answered local stand-ins.

- `broker/server.ts` takes model requests on a network port and lease commands on a local socket. It puts the gateway's credential in place of the client's and reads the cost out of each answer as it passes.
- `broker/gatectl.ts` is the one command the runner's SSH key can start: `open`, `close`, `status` or `probe`. It prints one line of JSON and exits 0 when done, 2 when refused, 1 when something broke.
- `broker/probe.ts` calls one address and port and says `answered` for a connection that was made, `refused` for one that failed, and `blocked` for silence until the limit. `blocked` alone cannot tell a firewall from a device that is off. It counts for a firewall only when a control, a call to the same address and port from a place that no firewall cuts off, was `answered`. `refused` counts for neither. The file imports nothing of ours, so it can be copied to the worker alone.

## Patch gate

`gate/gate.ts` applies a worker's patch to a temporary index on a bare clone and judges the resulting tree. No returned file is written to disk as a file, though the clone does keep the new objects. `gate/cli.ts` runs it in a process of its own, with no token in its environment and 60 seconds to answer. `publish` calls it, and no real patch has met it yet. `gate/refused.json` lists the names and trees the sandbox may never change.

- A path may use `A-Z a-z 0-9 . _ / -` and at most 200 characters. A file with any other name cannot be edited from the sandbox. On 2026-12-29 agent-harness-core had no such file among 518.
- A file or folder whose name starts with a dot is refused at any depth, whatever tool it belongs to. So is one named `HEAD`, in any letter case, because git takes a folder that holds that file, `objects` and `refs` for a repository, and runs commands that its config names.
- `core/claude/hooks` is refused because the push runs `pre-push` from that folder with the GitHub token in its environment, so a hook written in the sandbox could read the token once it was merged. The checks before the push rely on the same hooks.
- `test/preload-allowlist.ts` is refused because Bun runs it before every test in agent-harness-core, so an edit there could turn any check green. A target repository whose `bunfig.toml` preloads another file needs that file added to `trees` in `gate/refused.json`, in lower case, along with every file it imports.
- An added line may hold no control, format or other invisible character except a tab. Unusual spaces, the blank braille pattern and private-use characters are not caught. Editing a line that already holds a hidden character is refused as well.
- A check file may not change. Neither may a path that contains a check file's path, because `bun test a/b.test.ts` also runs `x/a/b.test.ts`. Write `./a/b.test.ts` in a check command, which runs that one file. In the list of check files the name has no `./`, and an entry that matches no file stops the gate.
- In a later round, files that earlier rounds changed are judged against the new check files too. Such a file may be a check file only when it is listed by its own name. An entry for a whole folder is refused if an earlier round changed something in that folder, until each of those files is listed as well. A file that was deleted there cannot be listed, so then list the folder's files one by one.
- A new file that Bun could load in place of a check file is refused, such as `h.ts` next to `h/index.ts`. Letter case does not matter there: `H` stands in for `h.ts` too. Two rare cases still pass: a new `h.ts` when the check file lies in a folder named like a script, such as `h.js/index.ts`, and deleting `k.ts` when only `k/index.ts` is listed.
- The child answers `patch-unreadable` for a patch git cannot read, and also when the gate itself breaks or runs out of time.
