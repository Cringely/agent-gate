# Sandbox

For running an unattended agent in a virtual machine that holds no credential and reaches only a model broker. **It is not usable yet.** There is no runner, and no machine has been built on a host yet.

What is here now:

- `capture/` records what Claude Code sends, so that the broker's rules can be written from it. `capture/shape.json` is the merged result of the runs below, made with `capture/merge.ts`.
- `image/claude.env` and `image/claude.args` are the environment and flags that the capture and the worker image share.
- `broker/` is the model broker: its rules, the lease and the server. See "Broker rules", "Broker lease" and "Broker server".
- `gate/` judges the patch a worker returns. See "Patch gate" below.
- `image/worker-setup.sh` builds the worker, and `image/sbx` runs a job on it. See "The worker image".
- `image/gateway-setup.sh` builds the gateway. See "The gateway image".
- `host/` prepares the Proxmox host's network and machines and watches them. See "The host scripts".
- `codes.ts`, `errors.ts` and `json.ts` are shared by the later parts.
- `fakes.ts` holds local stand-ins for outside services, for tests.

## The worker image

`worker-setup.sh <api-key | subscription>` turns a fresh Ubuntu 24.04 machine into the worker and shuts it down. Its first lines say which three files to put beside it. Make `harness.tar` on the workstation from a clean clone of agent-harness-core with `git archive --output=harness.tar <full commit id>`, run `sha256sum harness.tar` there and put the hash into `worker.env` as `HARNESS_SHA256`. The build stops when the file on the machine has another one. It checks every download against `pins.env`, and stops when the processor offers virtualization or lacks AVX2. The pinned git is the one the pinned Ubuntu image holds, so a new image can need a new git pin.

`sbx` is the only thing the runner calls on the worker: `put`, `start`, `done`, `get` and `probe`. A job runs the task's check on the untouched files, installs the harness, runs the agent as one user, takes the patch, puts the check files back and runs the check as another user.

`image/job.test.ts` runs whole jobs with a stand-in for Claude Code. It adds users and writes to system folders, so it runs only on a GitHub runner, or as root with `SANDBOX_JOB_TEST=1` on a Linux machine you can throw away.

## The gateway image

`gateway-setup.sh <api-key | subscription>` turns a fresh Ubuntu 24.04 machine into the gateway and shuts it down. Its first lines say which three files to put beside it. Near the end it switches SSH to the final settings and prints `LOGIN needed now`. Log in as root from a second session within five minutes, or it puts the old settings back and stops.

After the build, `root` can log in only with the administrator's key and `gate` only with the runner's, both only from the workstation. `gate` can start `broker/gatectl.ts` and forward to port 22 of the worker, and nothing else.

The provider's credential is not part of the build. `broker.service` fails and tries again every two seconds until it is there. Put it in once the finished gateway runs and its host key is on file. Every build makes a new host key, and an ssh that takes an unknown one on trust could hand the credential to another machine at that address. So first write the key into a known hosts file outside every checkout, as a line that begins with `sandbox-gateway`. The key is in `gateway.console`, which `vm-build.sh` leaves on the host. Never take it from the network.

Then run this from PowerShell 7.4 or later. Give the known hosts file with forward slashes and without a blank in its path. The value only passes through a pipe:

```powershell
op read --no-newline <reference> | ssh -o StrictHostKeyChecking=yes -o UserKnownHostsFile=<known hosts file> -o HostKeyAlias=sandbox-gateway <gateway-admin> 'cd /etc/sandbox-broker && install -m 0400 -o broker -g broker /dev/stdin new && test -s new && mv -f new credential && systemctl restart broker'
```

A read that gave nothing makes the line fail, and the credential that was there stays in use. Afterward wait a few seconds and check that `systemctl is-active broker` on the gateway says `active`. The line succeeds even when the value is wrong.

## The host scripts

Everything in `host/` is for the Proxmox host. The files hold names such as `@WORKER_ID@` and do not work as they are. Copy `host/host.env.example` to a folder outside every checkout, put the real values in, and run `bun tools/sandbox/host/render.ts <host.env> <new folder>`. The result names the host, so it stays out of every repository.

Proxmox asks `start-check.sh` before it starts a finished machine, and it does that only for a file in a storage that takes snippets. No script here changes a storage, so do it once by hand, as root on the host. `grep -A 5 '^dir: <storage>$' /etc/pve/storage.cfg` shows the content types that the storage named `SNIPPETS` in `host.env` has now. Then add one:

```bash
pvesm set <storage> --content <types it has now>,snippets
```

To undo it, give the same command the old types alone. Do that only when both machines are destroyed, because neither starts without its check.

`preflight.sh` goes to the host on stdin and writes nothing there. Run it before `net-up.sh`. `vm-build.sh` runs it again and stops when it does. The others need the whole rendered folder at `/root/sandbox`, with the administrator's public key beside them as `admin.pub`. Start them with `bash`. Each one's first lines say what it does. The order is `net-up.sh`, then for each machine `vm-build.sh`, its setup script from `image/` and `vm-finish.sh`, then `api-token.sh`, `host-watch.sh start-gateway` and `host-watch.sh timer-on`.

They print `OK` or `STOP` and no name or address of the host, except that `preflight.sh` gives the numbers of guests to restart and `api-token.sh` ends with the token's rights. What Proxmox itself printed is in `host.log` in that folder. `host-watch.sh` compares the machines' firewall files, the host's own rule and the machines' settings in Proxmox with the rendered ones, so a change has to be made in both places. A change to a finished machine on Proxmox's web page, one to its cards, memory or processor for example, stops both machines within a minute or two. Only notes and tags are free. Nothing but the two machines may be attached to the sandbox bridge. After a render with another machine number or bridge, run `net-down.sh` and `net-up.sh` again. `vm-finish.sh` refuses a worker that it finished before, so to change one, destroy it and build it again.

To destroy a finished machine, run these as root on the host. Check the number first, because the last line deletes every disk with it on every storage, along with the firewall file and all rights to the machine:

```bash
bash /root/sandbox/host-watch.sh timer-off
qm stop <number>
qm destroy <number> --purge 1 --destroy-unreferenced-disks 1
```

Do not put either machine under Proxmox's High Availability. A stop only asks that service then and comes back at once, so the watch cannot tell when the machine is off.

`vm-build.sh`, the watch and the start check also refuse when a rule of another program stands in front of Proxmox's own in the chain `FORWARD`. An accept there would let the machines past every rule, and Proxmox would still say that its firewall runs. This shows the first rule of each, which has to be `-A FORWARD -j PVEFW-FORWARD`:

```bash
for tables in iptables ip6tables; do $tables-save -t filter | grep -m1 '^-A FORWARD'; done; ebtables-save | grep -m1 '^-A FORWARD'
```

`vm-finish.sh` sets the start check first of all. From then on the machine starts only when the host's own rule, the sandbox bridge, the firewall, its final firewall file and its settings are as the scripts made them, whether the runner, a person or Proxmox itself starts it. The worker also needs the timer of `host-watch.sh`, so run `host-watch.sh timer-on` again after a rebuild. A refused start names what is wrong in Proxmox's task log, and `qm config <number>` shows the settings. Before that, while a machine is being built, there is no such check, and the watch is off. In that time `vm-build.sh` holds back the first start until the preflight, the host's rule and the firewall with the build's file are right. The build's file lets the machine out to public addresses only and lets in only the workstation. A later start by hand during the build is not checked, so do not leave a machine half built.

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

Pictures and documents are not on the lists. No capture sent one, and a small file can cost many times what the broker expects from its size. So a task that makes the agent read a picture or a PDF ends in a refusal: the broker refuses the request that carries it, and `refused` in the lease's status counts it. Keep such files out of a task.

The worker holds its dummy in `ANTHROPIC_AUTH_TOKEN` for both kinds of credential. With `CLAUDE_CODE_OAUTH_TOKEN` the client sends the OAuth beta itself, and the rules refuse that. In subscription mode the broker adds it. Only an API key has been tried against the real provider, so this may still change for a subscription.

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

`gate/gate.ts` applies a worker's patch to a temporary index on a bare clone and judges the resulting tree. No returned file is written to disk as a file, though the clone does keep the new objects. `gate/cli.ts` runs it in a process of its own, which inherits no token and has 60 seconds to answer. The gate works, and nothing calls it yet. `gate/refused.json` lists the names and trees the sandbox may never change.

- A path may use `A-Z a-z 0-9 . _ / -` and at most 200 characters. A file with any other name cannot be edited from the sandbox. On 2026-12-29 agent-harness-core had no such file among 518.
- A file or folder whose name starts with a dot is refused at any depth, whatever tool it belongs to. So is one named `HEAD`, in any letter case, because git takes a folder that holds that file, `objects` and `refs` for a repository, and runs commands that its config names.
- `core/claude` is refused as a whole. Agents load its rules, skills, agent definitions and templates. The push also runs `pre-push` from `core/claude/hooks` with the GitHub token in its environment, so a hook written in the sandbox could read the token once it was merged. The checks before the push rely on the same hooks.
- `install/Install-Harness.ps1` and `install/Deps.ps1` are refused. In every project that has the harness installed, a hook runs them at the start of a session from the operator's own checkout and shows the agent what they report.
- The names on the list are those that agents load on their own. A file that a target's `CLAUDE.md` pulls in with `@path`, that one of its session hooks prints or that its settings name is not found by the gate, so add it to `trees` by hand. On 2026-12-29 agent-harness-core had no `CLAUDE.md`, and its hooks showed nothing else from the repository than what is on the list. A patch may change its `README.md` and `CONTRIBUTING.md`, which the reviewer reads as text of lower trust.
- A file or folder named `node_modules` is refused at any depth. Bun takes a package from the nearest one, so `test/node_modules/x` would load in place of the installed `x`.
- `test/preload-allowlist.ts` is refused because Bun runs it before every test in agent-harness-core, so an edit there could turn any check green.
- The gate reads every `bunfig.toml`, `package.json`, `tsconfig.json` and `jsconfig.json` in the commit that the patch goes onto, at any depth. It stops when one cannot be read or has a key that `settings` in `gate/refused.json` does not list. A patch cannot change these files, but many of their keys send Bun to a file that it can write. With Bun 1.3.14, `extends`, `paths`, `baseUrl` and `jsxImportSource` in `tsconfig.json`, `imports`, `exports` and `main` in `package.json`, and `test.root`, `loader` and `define` in `bunfig.toml` all changed what a check loads or runs. Before you add a key to the list, find out where it can point. `scripts` is on it, so when a check command runs one, list the files that the script runs as check files.
- The commit that the patch goes onto may hold only plain files, executable or not. A link or a submodule anywhere stops the gate, because a link at a protected name shows the text of a file that a patch may change. On 2026-12-29 agent-harness-core had neither.
- A `.gitattributes` in the commit stops the gate when it sets anything but the `attributes` in `gate/refused.json`. The check runs on what `git archive` writes, and `export-ignore`, for example, keeps a file out of that and leaves it in the merge.
- A committed `.env` file that Bun reads stops the gate too, because `NODE_PATH` in it sends an import to any folder.
- The gate looks closer at one key, `preload` in `bunfig.toml`. It stops when a `preload` there names a file that `gate/refused.json` does not cover. Add such a file to `trees`, in lower case, and write its exact name with `./` in front in `bunfig.toml`. What a preloaded file imports is not looked at, and neither is a `--preload` in the check command, so add those files to `trees` by hand. On 2026-12-29 the preloaded file of agent-harness-core imported only Node's own modules.
- An added line may hold no control, format or other invisible character except a tab, no private-use character, no blank braille pattern (U+2800) and no space other than the plain one. A line that already holds one of these cannot be edited from the sandbox, only deleted. On 2026-12-29 agent-harness-core had 10 such lines. Three hold private-use characters, all in `account/claude`, which is refused anyway, and none holds an unusual space.
- A check file may not change. Neither may a path that contains a check file's path, because `bun test a/b.test.ts` also runs `x/a/b.test.ts`. Write `./a/b.test.ts` in a check command, which runs that one file. In the list of check files the name has no `./`, and an entry that matches no file stops the gate.
- A green check is no proof against code that wants to deceive. The code under test runs in the same process as the test, so with one `process.exit(0)` it ends the run with success, and it can put another `expect` in place. Neither the gate nor CI, which runs the same tests, notices that. Only somebody who reads the change does.
- In a later round, files that earlier rounds changed are judged against the new check files too. Such a file may be a check file only when it is listed by its own name. An entry for a whole folder is refused if an earlier round changed something in that folder, until each of those files is listed as well. A file that was deleted there cannot be listed, so then list the folder's files one by one.
- A file that Bun could load in place of a check file may not be added or deleted, such as `h.ts` when `h/index.ts` or `h.js/index.ts` is listed. Letter case does not matter there: `H` stands in for `h.ts` too. An edit of such a file passes, so list the file that the check really loads.
- For a new version of Bun, run `bun tools/sandbox/gate/resolver-probe.ts` with it on Linux and on Windows. It repeats the runs behind the rules for `node_modules` and for files that load in place of others, and prints every case that gets past the gate. It does not repeat the runs for snapshots, `preload` and the settings keys.
- The snapshot file of a check file may not be added, changed or deleted either. `bun test` reads what `a.test.ts` expects from `__snapshots__/a.test.ts.snap` beside it. A snapshot file that an earlier round added has to be listed by its own name, like the test itself.
- The process of its own keeps tokens out of what the gate inherits, and nothing more. It runs as the operator, like its caller. If a crafted patch got git to run code, nothing would stop that code from reading the caller's environment or memory, or what is stored on the machine, such as a login file by its full path. Today only this makes it less likely: a patch over the caller's size limit or with a binary section never reaches git, the git settings of the user and the machine are off, and git starts no other program to show a diff. git is the version that the operator's machine has. Nothing here checks it, so keep it up to date. An account or a machine of its own for the gate would close this, and neither is built.
- The gate answers `patch-unreadable` for a patch git cannot read or that does not fit the commit. When the gate stops, breaks or runs out of time, there is no answer, and `runGateChild` in `gate/cli.ts` gives its caller `patch-unreadable` in that place.
