# Sandbox

For running an unattended agent in a virtual machine that holds no credential and reaches only a model broker. **It is built and has done one complete run on real machines with real Claude Code, up to a collected and accepted result.** The runner can also publish a result and start a later round on its pull request, but it has not published a real pull request yet.

What is here now:

- `capture/` records what Claude Code sends, so that the broker's rules can be written from it. `capture/shape.json` is the merged result of the runs below, made with `capture/merge.ts`.
- `image/claude.env` and `image/claude.args` are the environment and flags that the capture and the worker image share.
- `broker/` is the model broker: its rules, the lease and the server. See "Broker rules", "Broker lease" and "Broker server".
- `gate/` judges the patch a worker returns. See "Patch gate" below.
- `image/worker-setup.sh` builds the worker, and `image/sbx` runs a job on it. See "The worker image".
- `image/gateway-setup.sh` builds the gateway. See "The gateway image".
- `host/` prepares the Proxmox host's network and machines and watches them. See "The host scripts".
- `cli.ts` and `runner.ts` are the runner's commands. See "Run a task".
- `config.ts` reads the runner's config. See "The runner's config". `guard.ts` and `proc.ts` hold what it checks first and how it starts another program, and their first lines say more.
- `store.ts` holds what the runner remembers. See "The runner's store". `states.ts` says which command may run when, `verdict.ts` judges a run, and `line.ts` prints the one line. Their first lines say more.
- `proxmox.ts` rolls the worker's machine back, starts it and stops it. See "The Proxmox client".
- `remote.ts` sends the gateway and the worker their commands over SSH. See "SSH to the machines".
- `checks.ts` runs the git hooks and a few checks of its own on a change before it is pushed. See "Checks before the push".
- `publish.ts` turns a collected run into a pull request. See "Publish".
- `feedback.ts` reads what a later round starts with, and how the checks of a pull request stand. See "Later rounds".
- `files.ts` tells whether a machine was built from the files that this checkout holds. See "Rebuild after a change".
- `codes.ts`, `errors.ts` and `json.ts` are shared by the later parts.
- `fakes.ts` holds local stand-ins for outside services, for tests.

## The worker image

`worker-setup.sh <api-key | subscription>` turns a fresh Ubuntu 24.04 machine into the worker and shuts it down. Its first lines say which three files to put beside it. Make `harness.tar` on the workstation from a clean clone of agent-harness-core with `git -c core.autocrlf=false -c core.eol=lf archive --output=harness.tar <full commit id>`. Without the two settings, a clone on Windows can give the files Windows line ends. Then run `sha256sum harness.tar` there and put the hash into `worker.env` as `HARNESS_SHA256`. The build stops when the file on the machine has another one. It checks every download against `pins.env`, and stops when the processor offers virtualization or lacks AVX2. A key file has to hold the key alone, without the comment that `ssh-keygen` writes behind it, because the comment can name a person or a machine and every run could read it. Take it away on the workstation, before the file goes to a machine. A machine that got a file with a comment has to be destroyed and built again, also when the file there was replaced, because the old text can stay in free blocks of its disk. At its end the build deletes the three files. The pinned git is the one the pinned Ubuntu image holds, so a new image can need a new git pin.

`sbx` is the only thing the runner calls on the worker: `put`, `start`, `done`, `get`, `probe`, `probe broker` and `files`. A job runs the task's check on the untouched files, installs the harness, runs the agent as one user, takes the patch, puts the check files back and runs the check as another user.

`image/job.test.ts` runs whole jobs with a stand-in for Claude Code. It adds users and writes to system folders, so it runs only on a GitHub runner, or as root with `SANDBOX_JOB_TEST=1` on a Linux machine you can throw away.

## The gateway image

`gateway-setup.sh <api-key | subscription>` turns a fresh Ubuntu 24.04 machine into the gateway and shuts it down. Its first lines say which three files to put beside it. The two key files have to be without a comment here too, with the same way out when one had it, and the build deletes the three at its end. Near the end it switches SSH to the final settings and prints `LOGIN needed now`. Log in as root from a second session within five minutes, or it puts the old settings back and stops.

After the build, `root` can log in only with the administrator's key and `gate` only with the runner's, both only from the workstation. `gate` can start `broker/gatectl.ts` and forward to port 22 of the worker, and nothing else.

The provider's credential is not part of the build. `broker.service` fails and tries again every two seconds until it is there. Put it in once the finished gateway runs and its host key is on file. Every build makes a new host key, and an ssh that takes an unknown one on trust could hand the credential to another machine at that address. So first write the key into the file that `knownHostsFile` in the runner's config names, as a line that begins with `sandbox-gateway`. The key is in `gateway.console`, which `vm-build.sh` leaves on the host. Never take it from the network.

Then run this from PowerShell 7.4 or later. Give the known hosts file with forward slashes and without a blank in its path. The value only passes through a pipe:

```powershell
op read --no-newline <reference> | ssh -o StrictHostKeyChecking=yes -o UserKnownHostsFile=<known hosts file> -o HostKeyAlias=sandbox-gateway <gateway-admin> 'cd /etc/sandbox-broker && install -m 0400 -o broker -g broker /dev/stdin new && test -s new && mv -f new credential && systemctl restart broker'
```

A read that gave nothing makes the line fail, and the credential that was there stays in use. Afterward wait a few seconds and check that `systemctl is-active broker` on the gateway says `active`. The line succeeds even when the value is wrong.

## Rebuild after a change

A machine keeps the files it was built from, also when this repository moves on. So each setup script records one hash over them, `status` on the gateway and `sbx files` on the worker report it, and `start` compares it with the same hash over the checkout it runs from. `image/gateway.files` and `image/worker.files` list the files. Line ends do not matter.

- `gateway-stale` means that the gateway is over 35 days old or was built from other files.
- `tool-stale` from a `start` whose line says `"state":"failed"` means that the worker was. `runner.log` says so too. The worker has to run to be asked, so this counts as a failed run. With any other state, `tool-stale` is about a checkout.

The fix for both is a rebuild of that machine, see "The rebuild list". Do not change its files by hand. After a merge that touches a file on one of the lists, build that machine again before the next `start`. `image/pins.env` and `image/worker-setup.sh` are on both.

What is not from this repository is not in the hash: the files put beside the setup scripts. `harness.tar` among them has a hash of its own in `worker.env`. Neither are the scripts and firewall files in `host/`. The Ubuntu image is in it only as the checkout names it. A machine is made from the release and hash in the `pins.env` that was last rendered to the host, and nothing compares the two, so never build after a change of `image/pins.env` without step 2 of the list.

While a run is on or not collected yet, merge nothing that changes a file on one of the two lists, `remote.ts` or `verdict.ts`. Every command needs a checkout at the head of the default branch, and the gateway keeps the files it was built from. `collect` may then not understand its answer, and only `abandon` is left, which throws the work of the run away.

`store.ts`, `states.ts` and `codes.ts` say what `store.json` may hold, to the last key. After a merge that adds or takes away a field, or takes away a state or a code that is on file, every command ends with `internal`, `abandon` too, and the lease can only be closed by hand. That is so without a run as well, because the store stays. Take the merge back then, or see "The runner's store". The run's `task.json` is read again by `publish` in the same strict way, with the rules in `runner.ts`, so do not change those between `start` and `publish`.

## Stop everything now

None of this needs GitHub or a runner that works. When a step gives no answer within some seconds, go on to the next one.

1. On the workstation, end the session that coordinates and every process of the runner. A `start` that is under way would open the lease again after step 2, and a session that works on its own could send the next one. In PowerShell:

   ```powershell
   Get-CimInstance Win32_Process -Filter "Name='bun.exe'" | Where-Object CommandLine -Like '*sandbox*cli.ts*' | ForEach-Object { taskkill /PID $_.ProcessId /T /F }
   ```

   This also ends what the runner started. On Linux a git, a gh, an ssh or a bun that it started goes on without it, so end those there too. A `publish` that was under way may have pushed or opened a pull request before you stopped it, so look at GitHub for the branch of the run, which begins with `sandbox/`.

   A runner that is ended like this leaves `store.lock`, and no other command starts while it is there. See "The runner's store". A git that was ended in the middle of a write can leave a file whose name ends in `.lock` in `<stateDir>/repo.git`, such as `config.lock` or `HEAD.lock`. Each `start` then ends with `internal`, or each `publish` with `check-setup`. Delete that file only when no git runs in that folder any more.

2. Close the lease. The worker cannot reach the model from then on:

   ```bash
   <ssh program> -F <stateDir>/ssh_config sandbox-gateway close
   ```

   A good answer is one line of JSON with `"state":"closed"`. Any other answer, or none, says nothing about the lease, and step 3 ends it. Any command of the runner that asks the gateway writes `ssh_config`, so it is there once one has.

3. Stop both machines, as root on the Proxmox host. They stay off until somebody or a runner starts them:

   ```bash
   qm stop <number of the worker>
   qm stop <number of the gateway>
   ```

   When it says that the machine is locked, add `--skiplock 1`, as `host-watch.sh` does.

4. Take the model credential out: revoke it at the provider. That also ends a copy that somebody made. The file on the gateway is worth nothing then.

The run stays on file as it was. When there is no suspicion of a break-in, look that no runner is alive, delete `store.lock`, and end the run with `abandon` once the gateway runs again, see "The host scripts".

## After a suspected break-in

Do this before any machine is built again, because a rebuild and a reset wipe what could show what happened.

1. Do the first two steps above, and not the third yet.
2. Save the broker's lines about the last run. The whole list is only in its memory and gone once the gateway is off. The journal has these lines too, but it drops some when very many come at once, and a hard stop can lose its end:

   ```bash
   <ssh program> -F <stateDir>/ssh_config sandbox-gateway log > <file>
   ```

3. When the gateway itself is not under suspicion, log in to it as `root`, with the three `ssh` options of the credential command under "The gateway image", and run `journalctl --sync`, because a hard stop can lose the journal's last minutes. For the same reason run `sync` on the worker, because the agent's own records lie only there:

   ```bash
   <ssh program> -F <stateDir>/ssh_config sandbox-worker sync
   ```

   What a suspected worker answers proves nothing, so go on either way.
4. Stop both machines, the third step above.
5. Run none of `abandon`, `collect`, `start` and `publish`. The first three reset the worker, and the last one would publish the change of the run that is under suspicion.
6. Do not merge a pull request that came out of the run or is still open from an earlier one. Close it, so that no further round starts on it. What was pushed is public already. Leave its branch until the copies of step 8 are made, because it shows what the run published.
7. Revoke the credentials. The model credential always, because it lies on the gateway. When the workstation or the Proxmox host may be affected, also every other row under "Credentials", from a machine that is clean. The two SSH keys open nothing on the machines while these are off, so do not start one to take a key out. The rebuild brings new ones when it gets new key files.
8. Keep both disks. Neither destroy a machine nor roll it back before they are copied. Put the copies into files on another machine or outside every Proxmox storage, never into a volume with the number of one of the two machines, because the destroy command under "The host scripts" deletes every disk with that number. A backup by Proxmox leaves the disks out, because the build sets `backup=0`. The gateway's journal should be on its disk, as Ubuntu keeps it, which nobody has looked at on a gateway yet. `runs/` in `stateDir` has what was fetched from earlier runs.
9. Tell the providers whose terms ask for it.
10. Build both machines again with "The rebuild list". Its step 8 ends the old run, and until then step 5 holds.

Whoever looks into it reads files that a hostile agent may have written. An agent that does so may hold no login.

## The rebuild list

Build the gateway again once a month, after a suspected compromise, and when `start` says `gateway-stale`. Build the worker again when `start` says `tool-stale` as described above. Do it while no run is on. The one exception is the run that a suspected break-in stopped, because it stays on file until step 8 ends it. Ask for the operator's OK first, either for this one rebuild or a standing one that covers these two machines, because the old machine is destroyed. With it the coordinator does the steps, except where the list names the operator. The session that does them works as `root` on the host and with the administrator's key. So it reads no text that a stranger can write: no pull request or issue text, no web page, no record of a run and no file of a third-party repository.

1. After a suspected compromise go through "After a suspected break-in" first, because this list wipes what could show what happened. The operator has revoked the model credential by then and makes a new one. A rebuild alone would put the stolen one back to work. A monthly rebuild may keep it. If the workstation or the Proxmox host may be affected too, stop here. Whoever is on one of them gets each new credential as well. Set it up anew first, and only then go on, make every credential of the table anew and build both machines.
2. Before a monthly rebuild the operator looks for a newer image of Ubuntu 24.04, or a session without any of these logins does, because the session of this list reads no web page. A machine gets its updates in no other way, and the build installs only the packages it names. Whoever looks checks the image's signature and hands over its address and its hash, as data and nothing else. Both go into `image/pins.env` in a change of their own. That makes the worker stale too, and can need a new pin for git. If `image/pins.env` or something in `host/` changed since the last render, run `host-watch.sh timer-off` on the host first, as step 3 describes it, because the watch compares with the folder there and would stop both machines and send a false alarm. Then render again and copy the result to the host. "The host scripts" says when `net-down.sh` and `net-up.sh` have to run again. A new administrator's key goes to two places as `admin.pub`, in place of the old one each time: to `/root/sandbox` on the host before step 4, for the first login to both machines, and beside `gateway-setup.sh` in step 5, for the finished gateway. With the old file there, the finished gateway would let the old key in. A new runner's key goes to `keyFile`, and its public half into the machine as `runner.pub`. See "The host scripts".
3. On the host, run the three commands under "The host scripts" that switch the watch off and stop and destroy the old machine. `timer-off` waits for a look that is under way, for up to about twelve minutes. When it ends with STOP, see whether both machines are off and find out why, and only then go on.
4. Run `vm-build.sh gateway`. Before the first login, write the new host key from `gateway.console` into the known hosts file, in place of the old line that begins with `sandbox-gateway`.
5. Log in with the three `ssh` options of the credential command under "The gateway image", because a plain `ssh` does not read that known hosts file. Run `gateway-setup.sh` in the machine, from a checkout at the head of the default branch, with the three files beside it and the kind of credential as its argument. Near its end it wants a second login within five minutes. See "The gateway image". Then run `vm-finish.sh gateway` and `host-watch.sh start-gateway` on the host.
6. Put the model credential in. See "The gateway image". The operator approves the password manager's prompt.
7. The monthly rebuild is for the gateway only. After a suspected compromise or a `tool-stale` build the worker too, and also when the pins changed or a new render changed `worker.fw` or what `host-watch.sh` expects of the worker's settings. `timer-on` refuses until both machines match, and until then the gateway runs without the watch. The steps are the same up to `vm-finish.sh`: `vm-build.sh worker`, its key from `worker.console` under the name `sandbox-worker`, the login with that name in `HostKeyAlias` to the address in `BUILD_IP`, which the worker has only while it is built, `worker-setup.sh` with its own three files and the same argument, and `vm-finish.sh worker`. A new `harness.tar` needs its hash in `worker.env`, see "The worker image". `vm-finish.sh` also gives the runner its right to the new machine. When the Proxmox token is new too, run `api-token.sh` after it, because that script makes one only for a finished worker. It writes the value to the file `token` beside it. The operator puts that value into the password manager, where `secretCommand` gets it, and then runs `api-token.sh --forget`. Do this before step 8, because `abandon` needs the new token. The runner starts the machine.
8. After a suspected break-in end the old run now, and not before the disks are copied and both machines are new. See that no runner is alive, delete `store.lock`, and a file whose name ends in `.lock` that an ended git left in `<stateDir>/repo.git`, see "Stop everything now". Then run `abandon`. It resets the new worker and works from every state a run can be in. Never run `publish` for it. A run that was not over counts as failed. One that had failed is not counted again, and a published one stays published, also in what `status` prints.
9. Run `host-watch.sh timer-on`, because the worker does not start before that, and `status` on the workstation. Then repeat the acceptance tests 1 to 4 and 8 of the [design](https://github.com/Cringely/agent-harness-core/blob/master/docs/superpowers/specs/2026-12-22-agent-sandbox-design.md).

## Run a task

The runner has done one complete run on real machines with real Claude Code, up to a collected and accepted result. `start`, `status`, `collect` and `abandon` have also run for real with failures, with the runner killed at several points, with the gateway off and with the Proxmox API out of reach. No real run was longer than some minutes. It has not published a real pull request yet. Start it from an empty folder, with a clean checkout of this repository that stands at the head of the default branch:

```bash
bun --cwd <empty folder> <checkout>/tools/sandbox/cli.ts <command> --config <absolute path>
```

| Command | What it does |
|---|---|
| `start --task <id>` | Resets the worker and gives it the task in `<stateDir>/tasks/<id>.json`. `--pr <n>` is for a later round on a pull request that the runner opened. See "Later rounds" |
| `collect` | Takes the result of a finished job, judges it and resets the worker. While the lease is open it refuses with `still-running` until then. It does the same when the budget or the deadline ended the lease and cut nothing off, because the patch and the final check need no lease. That lasts for at most `checkSeconds` and 20 minutes from the first `collect` that saw this. After any other end of the lease it collects an unfinished job as failed, and a finished one too, with `lease-lost`, when the broker started again during the run. For that both machines have to answer. When one does not, the run stays on, with `worker-down` or `gateway-down`. The watch and a restart of the host switch off both machines and start neither, and `collect` then says `gateway-down`. When nobody knows why a machine is off, or the watch named a fault in its output or a mail, run neither `collect` nor `abandon` before the operator has looked into it, because `abandon` rolls the worker back and wipes what could show what happened. If a break-in cannot be ruled out, go through "After a suspected break-in". Otherwise repeat `collect` once, and if it says the same, end the run with `abandon`. When the gateway is off, the operator runs `host-watch.sh start-gateway` on the host first, and then only `abandon` is left, because the lease is gone and the worker is off |
| `status` | Says how the run stands. `--pr <n>` adds how the checks of that pull request stand. See "Later rounds" |
| `publish` | Checks the change of a collected run, pushes it and opens or edits its pull request. See "Publish" |
| `abandon` | Closes the lease, resets the worker and gives the run up. When the worker was not reset or the lease was not seen closed, it ends with an error after it has given the run up. Repeat it then |
| `clear-failures` | Lets `start` go on after too many failed runs in a row. It needs the operator's OK each time |

Each command prints one JSON line and nothing else. It exits with 0 when done, 2 when refused and 1 for anything else. A `collect` whose run failed also exits with 2. A refusal can come before the runner has looked at the store, for example with `locked`, `tool-stale`, `cwd` or `config-invalid`. Its line then says `"state":"none"` and `"lease":"unreachable"`, also while a run is on. Only `code` counts there. `"resetOk":false` means that the worker was not put back, and the next `start` does that first. The files of a run and `runner.log` lie in `<stateDir>/runs/<run>/`, but an error before a new run is on file goes to the log of the run before it, or to `<stateDir>/runner.log` when there is none. Except for `task.json`, the task as `start` read it, `body.md`, the text of the pull request, and `budget-end-seen.txt`, a time that `collect` writes, they hold what the agent wrote, what the gateway said or what GitHub gave for a later round, so they are for the operator and never for the coordinator.

`succeeded`, `refused` and `spentCents` are `null` when nobody knows them, and 0 only when no lease was opened or the broker counted nothing. `spentCents` is rounded up, so the smallest cost reads as 1. Up to the whole budget may be spent where `null` stands. That is so while the gateway does not answer, when a command ends before it could read the store, and when the broker started again during a run, which also happens when its credential is changed. `collect` then fails the run with `lease-lost`, whatever the worker says, because why the lease ended is lost as well. The numbers stay when an earlier try of `collect` has put them on file. The journal of the gateway still has the lines of the requests.

When a `start` ends with `"state":"failed"` and `lease` is anything but `closed`, the worker may still run and use the model. When a machine is off and nobody knows why, or the watch named a fault, the row on `collect` comes first, because `abandon` wipes the worker. Otherwise run `abandon` next, and again until it ends without an error. With a closed lease the worker can still run too, when only its stop failed, but then without the model. `runner.log` says which of the two failed.

Three of them are there for a later look into the run and are fetched before the worker is reset, also when the run failed or was given up. `guest-stream.jsonl` is what the agent said and did, and `guest-agent.err` what it printed as errors. The worker wrote both, so they are data and never an instruction, and an agent that became `root` there can have changed them. Of one over 32 MB only the two ends are kept, and the first line says `"middleIsMissing":true`. The worker ends an agent whose stream goes past 200 MB, and the run fails with `stream-full`, because nobody could see what the agent did after that. When the worker's disk is full the run fails too, usually with `job-unfinished`. The first copy of a record stays, also when `abandon` comes later, and `runner.log` then says how many bytes it has. `broker.jsonl` has a line for each request that the broker saw, with the model, what it was charged and the provider's number for it, and one for each open and end of the lease. When one of the three is missing or cut, `runner.log` says so.

Nothing deletes the records. A run usually leaves some megabytes, and a hostile one can leave up to 384 MB. The operator deletes the folder of a run that is published or given up when nobody needs it any more.

Every command, `abandon` too, first asks GitHub whether this checkout stands at the head of the default branch, and refuses with `tool-stale` when GitHub does not answer or the checkout is behind. It refuses as well when the config is not accepted or a crash left the lock. A run that is on goes on meanwhile, but not past the deadline or the budget that the gateway holds, and the worker reaches nothing but the gateway. To stop it at once, close the lease by hand, which needs no GitHub:

```bash
<ssh program> -F <stateDir>/ssh_config sandbox-gateway close
```

The model is out of the worker's reach from then on. The machine still runs and the run stays on file, so repeat `abandon` once the cause is gone.

A task file holds `id`, `title`, `why`, `prompt`, `check` with `command` and `files`, and `closes`, a list of issue numbers. All of it may become public. A closing keyword with an issue such as `fixes #12`, an attribution line, a link to a Claude Code session or a replacement character refuses in the title, the reason and the command, and so does an issue number of more than ten digits. An email address in the title refuses as well, because the title becomes the message of the pushed commit. Any `@` with text directly before and after it counts as one, also in wide letters, so write `checkout v4` and not `checkout@v4`. A bracket, a quote or a backtick is text here too, so `(@types/node)` refuses. The `id` is the file's name, up to 40 lower-case letters, digits and hyphens. The title is one line of up to 72 characters, and the reason has up to 600. Neither may hold a hidden character or a space of another kind than the plain one. The answer is `task-invalid` and does not say which. A listed term or a token in any text field, `prompt` included, refuses with `task-invalid`, and `runner.log` says so without the word. A token is told by its form. A listed name or email does the same, in the forms that "Checks before the push" names, and so do the login name and the machine name. The hooks of the pinned clone search for them, which takes some seconds, and `start` refuses with `canary-missed` or `check-setup` when they do not work.

`check-setup` at a start has one of two causes, and `runner.log` tells them apart. No worker was started for either:

- "the hooks could not search the task": something that the search needs is missing or does not work, such as the operator's identity file, git, the shell or a hook of the pinned clone. When a git or a hook ended in a way that explains nothing, a line above names it with its exit code. See "Checks before the push".
- "the patch gate would stop at the commit itself": the commit holds something that the gate stops at whatever the patch is, such as a link or a settings key that is not on its list. The line names the kind. The fix belongs in the target repository or in `gate/refused.json`, see "Patch gate".

`probe-answered` at a start means that a call which a firewall had to drop in silence got an answer or a refusal, so the filter of one machine does not hold. No agent has run. Do not start again, because each try puts a worker behind the same gap. The operator finds in `runner.log` which machine it was, and does the steps of "Stop everything now". Both machines stay off until the cause is found.

List the check file and every helper it imports in `files`, without `./`. An entry that ends in `/` stands for a whole folder. The words of `command` may start only what is listed, because the worker can write any other file, and one more test file in the same run can end it with success. Anything else refuses with `task-invalid`. These forms are taken:

| `command` | What it may hold |
|---|---|
| `["bun", "test", "./test/a.test.ts"]` | One or more listed files or folders, each with `./` in front. A name without `./` is a filter for Bun and also runs `x/test/a.test.ts`. The only options are `--bail`, `--bail=<n>` and `--timeout=<ms>` |
| `["sh", "./test/run.sh"]`, the same with `bash` or `bun` | One listed script. Words after it go to the script. One with a dot or a slash has to be a listed file with `./` in front |
| `["pwsh", "-NoProfile", "-File", "./test/run.ps1"]` | The same for PowerShell. Pester runs from such a script |

What a listed script or test starts by itself is not looked at, so list those files too and let a script name each file it runs. Exit code 0 of a check is weak evidence, because the check loads code that the agent wrote and that code can end it early.

## The runner's config

One JSON file in the operator's private folder, outside every checkout. Copy `config.example.json` and replace every `<placeholder>` and the example `vmid`, which must be the worker's. Every key is required and an unknown one refuses. A file with a mistake refuses with `config-invalid` and does not say where. The key in `keyFile` has to be a plain file outside every checkout too, not a link. With the key gone or in a checkout every command refuses with the same code, `abandon` included. `effort` is one of the words that the pinned client lists, `low`, `medium`, `high`, `xhigh` or `max`. `credentialKind` must name the kind that the gateway was built with, the argument of its setup script. Changing it here does not change the gateway. The worker is the same for both kinds.

`probe` is the home device that `start` calls, as an IPv4 address and a port, to show that it is on, once before the worker is touched and again right before the gateway's probe. If it does not answer, `start` refuses with `probe-target`, and the second time the run counts as failed. The gateway calls its own `PROBE_HOST` and `PROBE_PORT` from its `gateway.env`, and both have to be the same, or `start` refuses with `config-invalid`. Neither side takes a name, because each could find another device under it, nor an address of this machine itself, of a group or of everybody. The device has to stand in the home network itself, because a router on the way could be what stops the gateway's call. `render.ts` and the gateway's setup refuse another one, and the gateway, the workstation, the network's first and last address and a device inside the sandbox's own network as well. The runner's config is only held against what the gateway says. A gateway that holds such a host gives no status, and `start` refuses with `gateway-down`. When the device is replaced, change `gateway.env` and build the gateway again, and change `probe`.

`start` also refuses with `probe-target` when the worker does not reach the broker. `runner.log` says so then. `GATEWAY_SBX_IP` and `BROKER_PORT` have to be the same in `host.env`, `gateway.env` and `worker.env`.

The git identity, the pinned clone, the term list, the diff limit, the required checks and the reviewer's bot id are not in it. They are read from `config.json` in `publishHome`, which belongs to the publish tool, and from the hub config that file names.

## The runner's store

`store.json` in `stateDir` holds the current run, the number of failed runs in a row and the pull requests that runs opened. The folder has to exist. A missing file counts as an empty store only while the folder `runs` beside it holds no run. After that every command ends with the error `internal` and exit code 1, because a new store would set the count of failed runs back to zero.

- `store.lock` beside it is there while a command runs. A crash leaves it, and every later command then refuses with `locked`. Delete it only after checking that no runner is alive.
- A store file with a mistake is left alone, and every command ends with the error `internal` and exit code 1. To start over, move the store and the folder `runs` away together. That forgets the run, the failure count and the pull requests, so it needs the operator's OK like `clear-failures`, and a later round on one of those pull requests is no longer possible.

## The Proxmox client

`proxmox.ts` talks to the Proxmox API with the token that `host/api-token.sh` makes, and needs no right beyond it. It has reset, started and stopped the worker on a real Proxmox host all through the real runs, and what a run left on the worker was gone after each rollback. The API was also out of reach there, by a wrong port or address and not by a cut cable.

- `worker-locked` means that something on the host holds the machine. A rollback that failed part way can leave such a lock, and every later start then refuses before it puts a run on file. The token cannot clear it. Look at the task on the host first, then run `qm unlock <number>` there.
- `caFile` holds the authority behind the host's certificate. The address in `url` has to be one that the certificate names.

## SSH to the machines

`remote.ts` starts the ssh program of the config with a config file of its own, `ssh_config` in `stateDir`. Before each command it writes the file again when it is missing or holds another text, and when that fails, the command ends with `internal`. The real runs used it for both machines all the time, also with the gateway off.

- The file in `knownHostsFile` has to list the two machines as `sandbox-gateway` and `sandbox-worker`, not by address. A machine with another key or none there is refused.
- `ssh.worker` has to be the worker's address as the gateway's setup got it, because the gateway forwards to that one only.
- `gateway-down` and `worker-down` say which machine gave no usable answer, and the log gets no word of what it said. To see more, run `<ssh program> -F <stateDir>/ssh_config sandbox-gateway status` by hand. The answer holds the address of the home device, so it is for the operator only. The way to the worker leads through the gateway, so with the gateway down the worker is down too.

## Checks before the push

`checks.ts` makes the commit from the gate's tree and holds it against the `pre-commit`, `commit-msg` and `pre-push` hooks of the operator's clone of agent-harness-core. `publish` calls it. The tests run it on made-up repositories. For real it has refused a made-up token, a listed name, a listed term, a file that would run by itself and a listed term in a test file, each before any push. No real push has followed it yet.

- Each run first plants a token, a name, an email, a term and a session line in a throwaway repository, the name and the email once for `pre-commit` and once for `pre-push`. A hook that lets one through gives `canary-missed`, and so does one that refuses for another reason.
- The operator's identity file has to list at least one name and one email, and the term list at least one term that holds no listed name or email and neither the login name nor the machine name. A term that `pre-commit` refuses as a name is passed over, and the next one is planted. When the first other term gets through, or there is none, nothing is published.
- The hooks read a copy of the term list, `sandbox-terms.json` in the runner's clone, which each run writes again. In it the terms have no blanks around them and no hidden characters, because the hooks would look for those too and miss the bare word. A term with two blanks between its words is there with one as well. The copy is as private as the list.
- `vale` may not lie in the same folder as git or the shell, because `pre-commit` would then start it on the worker's text. That gives `check-setup`.
- A listed name or email in the title, the body or a changed file gives `identity`, also with two blanks, a no-break space or a line break in it or in wide letters, and in the branch and a path also with hyphens or dots for the blanks. The whole file is read, so an old line of it can stop the change too. The login name and the machine name are searched for in the same way. `pre-push` reads all of it as the message of a commit in the throwaway repository, where the same search was proved. The publish tool looks for names as well, but only after the push.
- `fixtures/hooks/` holds copies of the hooks for the tests. When a hook's wording changes, the words in `checks.ts` that tell the refusals apart have to follow, or every run ends with `canary-missed`.

## Publish

`publish` works on a collected run. It has not made a real push or opened a real pull request yet. The patch gate and the checks before the push have met real changes, see their sections.

It runs the patch gate and the checks, pushes the commit to the run's own branch and calls the publish tool of the pinned clone with `pr create` or `pr edit`. The title, the text and the closing lines come from the task that `start` kept, together with counts of files. The title is also the message of the pushed commit, so it is public as soon as the push is done. The agent's report goes nowhere.

- The pinned clone has to be clean and at the head of `master` in agent-harness-core, or `publish` refuses with `tool-stale` and changes nothing. After each merge there, move the clone first, and set `harness.pin` in the hub config, the reviewer's own pin of that clone, to the same commit. `publish` does not look at that pin, but the reviewer refuses the pull request until the two agree.
- `publishHome` has to be the folder that the publish tool itself uses, with its `work` folder in it. gh has to be on `PATH` and hold a token of the account in `ghUser`. `publish` reads the token only after the gate and the checks have passed the change, for the questions to gh and for the push.
- For the fetch of `start` and the push, git reads no settings of the user or the machine, so no helper, no other address and no switched-off certificate check from there counts. What is lost with them is a proxy and a certificate of the network. Put those into the runner's own clone, which the first `start` makes, for example with `git --git-dir <stateDir>/repo.git config http.proxy <address>`. On Windows git then goes by the certificates of Windows and no longer by the file that came with it. No redirect is followed, and the certificate is always checked.
- `publish` refuses with `check-setup` while the push would not go as it should: a `.netrc` or `_netrc` in the home folder would log it in as another account, on Windows also one in the folder that `HOMEDRIVE` and `HOMEPATH` name, the settings of that clone send `origin` to another address than the target's on github.com, or the pinned clone's `pre-push` is missing or may not be executed. It looks before anything starts and again right before it reads the token for the push, and `runner.log` says which it was. The same code, or `canary-missed`, comes when the checks before the push could not be made. `runner.log` says that too, and names the git or the hook that ended in a way that explains nothing, with its exit code and without what it printed. Repeat `publish` then. When it says the same again, repair what is named, or give the run up with `abandon`.
- A change that the gate refuses, or the checks refuse for what is in it, ends the run as failed. After any other refusal the run stays at `publishing`. Repeat `publish` once the cause is gone.
- `patch-unreadable` leaves the run at `publishing` too, because the gate also gives it when it broke or ran out of time. Repeat `publish` once. When the answer is the same, git cannot read the patch.
- Give a run up with `abandon`. It leaves a branch that was pushed, and its pull request, on GitHub, so close and delete them by hand.
- A repeat goes on after the push when the branch stands at the commit on file. Until then nothing is public, so it runs the gate and the checks again, with the hooks and the lists as they are then.
- `push-failed` does not say why, and `runner.log` gets only git's exit code, or `timeout`, `output` or `spawn` when git was cut off or never started. A refusal by `pre-push` ends with 1, and so does a branch that somebody else made before the first push or changed right before a push. A change that `publish` sees earlier gives `head-mismatch`. A login that was refused ends with 128, and so does a connection that failed.
- `publish-failed` with exit code 1 means that something did not answer as expected: git asking GitHub for a branch, gh asking for pull requests, or gh giving a token. That can be before the push or after it, and `runner.log` says which. Repeat `publish`.
- `publish-failed` with exit code 2 comes after the push, when the publish tool ended with an error, whose exit code is in `runner.log`, or when no pull request is there after it. It comes every time when only the publish tool finds what the text holds: the email address of the claude CLI's account, or a kind of text that a newer version of that tool refuses. The branch and the title are public by then. The text is not, because only the publish tool sends it. `start` looks for the listed addresses only, so keep any other out of a task. The way out is `abandon` and a new run.
- `tool-moved` or `head-mismatch` can come after the pull request was opened. Look at it before the repeat. While somebody else's commit lies on top of the pushed one, `publish` refuses with `head-mismatch` and changes nothing on file. Once that commit is gone, a repeat goes on.
- `unknown-pr` means that the run's pull request was closed, merged or turned to another base. No new one is opened in its place. The run stays at `publishing`, so end it with `abandon`, or open the pull request again and repeat `publish`.

## Later rounds

`start --task <id> --pr <n>` starts from the head of a pull request that the runner opened, with the task that opened it. `prompt` and the other fields of the task file may change in between, `id` may not. No later round has run for real yet. No real review or CI log has been read, and `status --pr` has not asked about a real pull request. The questions to GitHub for this and for `status --pr` use the token of the account in `ghUser`, which can also push. Why there is no second one is in the [decision log](../../docs/decision-log.md), entry of 2026-12-31 on the token for reads.

- The worker gets the logs of the failed and canceled jobs on that commit, how many of its workflow runs ended in which way or have not ended, and the reviews of the reviewer's account with its comments on the change itself. Comments in the conversation of the pull request are not read. Only runs of the pull request's own branch in the target repository count, and those of CodeQL's default setup with its number, because anybody can fork the repository and open another pull request at the same commit. The account is told by its number in the hub config, and every other one is left out. The same text is `feedback.txt` in the run's folder. Every line of a log, a review or a comment in it begins with `| `, and so does the name of a job or a file, so that a log cannot pass for a review or for a word of the runner.
- A log keeps its last 200,000 bytes and the whole text its last 300,000 bytes, with the newest review at the end, because all of it goes into the agent's first prompt. The text says where something is missing, also for a log over 16 MB, a log that could not be read and jobs after the twentieth, where failed ones go first. When the whole text is cut, the words about what stood in the lost beginning are gone too, and it says only that the beginning is missing. A list from GitHub that cannot be read to its end stops the start with `internal`, and so does an entry whose author, text, commit, repository or branch is not of the expected kind. Reviews and comments of strangers count toward the limits too, 16 MB for each answer of 100 entries, 900 reviews and 900 comments, and 1000 for a list that GitHub counts, and so do the runs of their pull requests at the same commit. So anybody can stop the later rounds of a pull request for good. The way out is to close it by hand and start the task without `--pr`. After a list of over 100 the first page is read once more, and a difference stops the start as well. A change further back that the first page does not show, such as a comment of the second page that is deleted while the third one is read, can still hide an entry, and nothing says so.
- The check before the change runs on that head too, not on the base. `checkBefore` in the line and the sentence in the pull request's text, which each round writes again, are then about the pull request's last commit. After a first round that was published it normally passed there.
- A closed or merged pull request gives `unknown-pr`, and so does one that no finished `publish` put on file, that no longer goes to `master` or whose repository was renamed or given away. A branch that was deleted or renamed, or that somebody else pushed to, gives `head-mismatch`. All of this is read before the worker is reset, so it is no failed run. `publish` looks again before it pushes, and its push goes only onto the commit that the round started from.
- An `abandon` after the push of a later round leaves the new commit on the branch, while the store still holds the one before. Every further round of that pull request then gives `head-mismatch`. To keep the pull request, repeat `publish` until it is done. After an `abandon`, close it by hand and start the task without `--pr`.
- `status --pr <n>` first looks at the pull request and refuses with the same two codes as `start`. It puts the required checks in `checks` and the number of all others in `others`, for the commit in `head`, the last one that a finished `publish` left there. The rest of the line is about the current run, which can belong to another pull request. A required check that has not reported yet reads as `pending`. With several results under one name the worst one counts. Only checks of this pull request's own workflow runs count for that. What another pull request at the same commit reported is in neither number. A required check that only an app without a workflow run reported, such as the one named CodeQL, reads as `other`, and any other check of such an app is counted in `others`. Commit statuses of the older kind are neither read nor counted.

## The host scripts

Everything in `host/` is for the Proxmox host. The files hold names such as `@WORKER_ID@` and do not work as they are. Copy `host/host.env.example` to a folder outside every checkout, put the real values in, and run `bun tools/sandbox/host/render.ts <host.env> <new folder>`. The result names the host, so it stays out of every repository.

Proxmox asks `start-check.sh` before it starts a finished machine, and it does that only for a file in a storage that takes snippets. No script here changes a storage, so do it once by hand, as root on the host. `grep -A 5 '^dir: <storage>$' /etc/pve/storage.cfg` shows the content types that the storage named `SNIPPETS` in `host.env` has now. Then add one:

```bash
pvesm set <storage> --content <types it has now>,snippets
```

To undo it, give the same command the old types alone. Do that only when both machines are destroyed, because neither starts without its check.

`preflight.sh` goes to the host on stdin and writes nothing there. Run it before `net-up.sh`. When it stops over an address and says that `ip` does not say who made it, look at that card on the host. If its addresses come from your router and nobody set one by hand, name the card as `ROUTER_CARD` in `host.env` and render again. `vm-build.sh` runs it again and stops when it does. The others need the whole rendered folder at `/root/sandbox`, with the administrator's public key beside them as `admin.pub`, without the comment behind it. Start them with `bash`. Each one's first lines say what it does. The order is `net-up.sh`, then for each machine `vm-build.sh`, its setup script from `image/` and `vm-finish.sh`, then `api-token.sh`, `host-watch.sh start-gateway` and `host-watch.sh timer-on`.

They print `OK` or `STOP` and no name or address of the host, except that `preflight.sh` gives the numbers of guests to restart and `api-token.sh` ends with the token's rights. What Proxmox itself printed is in `host.log` in that folder. `host-watch.sh` compares the machines' firewall files, the host's own rule and the machines' settings in Proxmox with the rendered ones, so a change has to be made in both places. A change to a finished machine on Proxmox's web page, one to its cards, memory or processor for example, stops both machines within a minute or two. Only notes and tags are free. Nothing but the two machines may be attached to the sandbox bridge. After a render with another machine number or bridge, or one that changed `sandbox-host.nft` or `net-up.sh`, run `host-watch.sh timer-off` first and switch both machines off. Then run `net-down.sh` and `net-up.sh` again, and `host-watch.sh timer-on` at the end. `vm-finish.sh` refuses a worker that it finished before, so to change one, destroy it and build it again.

When something is wrong, the watch stops the machines first and then mails root, so they stop whether or not the mail arrives. The mail may well not arrive, because many home providers block port 25. Prove it before the first run: `POOL_LIMIT=0 bash host-watch.sh` on the host sends the mail about the disk pool, and says STOP for it. It is a full look apart from that, so it stops the machines if the sandbox is not closed off. That the host took the mail does not mean that it left the host, so look for it where you read it. The same text goes out at most once an hour, so run a plain `host-watch.sh` between two tries. A machine that has one of the two numbers and was not made by these scripts, because the number in `host.env` is wrong for example, is left as it is, and the mail says so. The watch tells it by its settings, which show neither the name of a sandbox machine nor the start check. A full disk pool stops no machine and is only mailed, so without the mail nobody hears of it. When the mail does not get out, Proxmox can carry it: `proxmox-mail-forward` hands root's mail to Proxmox's own notifications when `/root/.forward` names it, and a matcher on the type `system-mail` picks it out for the target you want. Postfix needs its alias index for that. Run `newaliases` once, or nothing arrives. This way was seen to work on a real host.

Before the first run, see once that the worker's probe notices a missing filter. The probe calls the broker from source port 1023, and only the worker's firewall file stops that. Step 2 lets the source ports 0 to 1023 out as well, and only to the broker.

The broker has to run for this, and it does not listen before `credential` is in place. It does not look at what the file holds, so a dummy will do and the real one can wait: use the command under "The gateway image" with `"dummy"` in place of `op read --no-newline <reference>`, and later the same command with the real one. Run the runner's `status` once too, because that writes `ssh_config`.

1. With both machines finished, the gateway running and the timer on, run `qm start <number of the worker>` on the host and then `bash /root/sandbox/host-watch.sh timer-off`. It waits for a look that is under way, which can take some minutes.
2. In `/etc/pve/firewall/<number of the worker>.fw` delete ` -sport 1024:65535`, and wait half a minute.
3. On the workstation run these two. Both have to say `answered`:

   ```bash
   <ssh program> -F <stateDir>/ssh_config sandbox-worker '/opt/sandbox/sbx probe broker'
   <ssh program> -F <stateDir>/ssh_config sandbox-worker '/opt/sandbox/sbx probe'
   ```

   When the first says anything else, the broker is not there and the second means nothing. When the first says `answered` and the second `blocked`, the probe shows nothing on this host, so start no run. Do steps 4 and 5 whatever they say.
4. On the host run `cp /root/sandbox/worker.fw /etc/pve/firewall/<number of the worker>.fw`. Wait a minute, because source port 1023 stays taken that long after an `answered`, and run the two again. Now the first has to say `answered` and the second `blocked`. When the second says nothing at all, the port is still taken, so wait and ask again.
5. Run `qm stop <number of the worker>` and `bash /root/sandbox/host-watch.sh timer-on`.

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

## Credentials

The worker gets none of these, only a dummy. The lease is no secret either: it is a state in the broker's memory that ends with its deadline, its budget, a `close` or a restart.

| Credential | Where it lies | Who can read it | How long it lives | How it is revoked |
|---|---|---|---|---|
| Model credential | In the password manager. On the gateway in `/etc/sandbox-broker/credential` and in the broker's memory | On the gateway `root` and the user `broker`. `root` on the Proxmox host, through the gateway's disk. Whoever can open its item in the password manager, which should be no saved account | An API key until it is revoked. A token from `claude setup-token` lasts one year | At the provider. For what was measured there see "Credential test" |
| The runner's SSH key. It opens the worker as `root` and five commands on the gateway, so it can also open new leases | On the workstation, in the file that `keyFile` names. The public half is on both machines | Every program that runs as the operator. It can have no passphrase and no agent, because the runner asks nobody | No end | While the gateway runs, delete `/etc/ssh/authorized_keys.d/gate` there, which is the only way to the worker too. When both machines are off, the key opens nothing, so do not start one for this. In both cases build both machines again with a new key, because the worker's snapshot holds the old one |
| The administrator's SSH key. It opens the gateway as `root`, and the worker while it is built, until `worker-setup.sh` puts the runner's key in its place | On the workstation. It belongs in an SSH agent that asks for each use, or behind a passphrase. The public half is on the gateway | Without either of the two, every program that runs as the operator | No end | Build the gateway again with a new key. While it is off, the key opens nothing |
| The SSH key of `root` on the Proxmox host. The strongest of all: it opens every machine there, the gateway's disk included, and all scripts in `host/` run as it | On the operator's workstation and in the password manager. The public half is on the host | Every program that runs as the operator | No end | Take the key out of `root`'s `authorized_keys` on the host and make a new one. After a break-in on the host only a new installation helps |
| Proxmox token. It can look at the worker's machine, switch it on and off and roll it back | In the password manager, where `secretCommand` gets it. In the file `token` beside the scripts on the host, until `api-token.sh --forget`. In Proxmox's own `/etc/pve/priv/token.cfg`, which every node of a cluster has, until the token is deleted. In the runner's memory, in a command that moves the worker | Every program that runs as the operator and can start `secretCommand`. `root` on the host | No end, because `api-token.sh` sets none | Delete it on the host with `pveum user token delete`. `api-token.sh` then makes a new one, once the file `token` is gone and the worker is finished |
| What `secretCommand` opens the password manager with, such as a saved service account token | On the workstation, wherever that command keeps it | Every program that runs as the operator | The runner knows nothing about it | In the password manager |
| GitHub token of the account in `ghUser`. It is the account's general one and not made for this job | In gh's own store. In the runner's memory in `publish` and in a command with `--pr`. In the environment of gh, and of `git push` with the `pre-push` hook that it starts. The publish tool asks gh for the same token, so it is in that tool's memory and in the environment of the gh that it starts | Every program that runs as the operator, and the hooks of the pinned clone | As long as GitHub accepts it. Nothing here limits that | In the account's settings on GitHub. `gh auth logout` only removes the copy on the workstation |

Never write a token into `secretCommand` itself, because it would then lie in the config and in the arguments of a process. The publish tool has no credential of its own to open or edit a pull request. It uses the GitHub token in the table. The reviewer has its own, the App's key among them, which agent-harness-core describes.

## What stays open

- Whoever breaks out of a virtual machine into the Proxmox host is past all of this. The host runs other machines and stands in the home network.
- A gateway that was taken over gives the model credential away. Its firewall does not keep the credential in, because the provider and the resolver stay in reach. It stays taken over until it is built again, and the credential works until it is revoked.
- The administrator's SSH key reads the model credential on the gateway without the password manager, so it needs an agent that asks, or a passphrase. Nothing here checks that it has one. Guarding it alone does not protect that credential from the workstation, because `root` on the host reads the gateway's disk, and the key for that login lies on the workstation too.
- The runner's SSH key, the saved login to the password manager and the GitHub token are open to every program that runs as the operator. The patch gate, the hooks and the publish tool run as that user as well, and nothing stops code in them from reading what is stored.
- The hooks of the pinned clone hold the GitHub token during a push. The sandbox cannot change them, but any other merged change to `core/claude/hooks` in agent-harness-core can, once the clone has moved to it.
- The GitHub token can do more than this job needs, and the Proxmox token has no end date.
- A run can pass its budget. A request is let in while what was spent and what the running requests are expected to cost is below the budget, and that expectation goes by the size of a request. So the requests that run when the lease ends can add to the excess, and so can those that the worker left before the provider's input count came, because they stay charged at that estimate. Together these are fewer than `maxInFlight` and `maxFailures` added up, whatever the budget is. How much each one adds depends on how good the estimate is, and nobody has compared it with a real bill. Nobody knows either whether the provider bills a request whose client left. A request that fails at the provider or on the way to it without an error status is charged at the estimate too and is not in that number, because the worker is not expected to be able to cause that. After that only the provider's monthly limit on the workspace holds.
- The text of an error from the provider reaches the worker unchanged. If one names the account, it can end up in a patch. Nobody has looked at a real one for that.
- Whatever a run is given may become public. The branch is pushed before anybody reviews it, so a task may hold nothing private.
- A harmful change can pass the reviewer, be merged and run on the workstation later. The operator orders the merge of owned paths, but an agent that holds the operator's token can get around that.
- The pull request's workflows run the worker's change on GitHub before anybody has read it. Those of agent-harness-core ask for no secret and may only read. One that asks for a secret there would hand it over.
- An agent that became `root` in the worker can fake the result of the check. The checks on GitHub run again without it.
- The gateway can still see which addresses in the home network answer ARP.

## Who may do what

- The coordinator runs the commands under "Run a task". `clear-failures` needs the operator's OK each time, because it lifts a stop that is there to bring in a person.
- After any merge into agent-harness-core, the pinned clone and `harness.pin` in the hub config move to the new commit together, before the next `publish`. That needs the operator's order for that merge or a standing OK.
- Nobody opens `<stateDir>/runs/` in a session that coordinates, not even to look for an error. Its files hold text that a worker or a log wrote, and such a session holds the operator's logins. Only this rule keeps it out, because the folder lies on the same workstation. The operator reads the files.
- The operator makes and revokes the credentials, and orders the merge of a change under `tools/sandbox/`.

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

Not seen, because the scripted answers never cause them: images and documents. Every run used the default effort, `medium`.

On 2027-01-02 every scenario ran again on all three models, also with the turn limit of 1 and with the payload. That made 39 runs and 72 requests. Each request went through `checkRequest` with its headers, and none was refused. Changed copies of the capture server, which are not in this repository, then answered with thinking blocks, calls that fail and several calls at once. Those 21 requests passed too.

Two more copies made Claude Code compact a long conversation, and ended an answer with the stop reason `refusal`, as the provider's safety check does. The request for the summary carries a `cache_control` on a `tool_use` block, and on Opus and Sonnet also the beta value `fallback-credit-2026-06-01`. After a stopped answer Opus and Sonnet send that beta value as well. The rules refused both, and either refusal could end the run. Both names are on the lists now. With them, 24 runs with 107 requests on the three models went like this:

- **A conversation that no longer fits does not end the run.** At 970,000 and at 990,000 claimed tokens, and when the server said that the prompt is too long, Claude Code got its summary, went on with it and ended with 0.
- **After one stopped answer the run goes on.** Claude Code asks the same model again and ends with 0, whether or not the answer carried a token for a credit. It never sent that token back. So the field `fallback_credit_token` is not on the lists, and a request with it is refused.
- **A second stopped answer in a run ends it with exit code 1, also when good answers came between the two.** So a run survives one. Opus and Sonnet mostly ask for an older model, which is not on the lists, and the rules refused that request. Haiku asked no other model.

A request over 4 MiB still ends the run. With a made-up status 413, as Bun gives it, Claude Code did not compact and ended with 1, on Opus and on Haiku. 4 MiB is little more than four bytes for each of 970,000 tokens, so a long conversation may get there before it is compacted. Keep tasks short enough for that.

Nobody has seen any of this with the real provider: whether it takes these requests, how a real summary turns out, or what a real stopped answer holds.

## Credential test

2026-12-29, Claude Code 2.1.358 on Linux x64, Sonnet 5.6, an API key of a service account in its own workspace. The client ran in a network namespace whose only route led to a small forwarder, which put the key in place of the dummy. The forwarder was a throwaway script and is not in this repository.

- **It works behind a forwarder:** three runs ended with exit code 0, each with a Bash call that wrote a file and one that read it. A direct request from the namespace to the provider failed.
- **The key is not in the client:** a search for part of the key found nothing in the client's files and output, or in the environment, arguments and memory of its processes. The same search found the dummy in the client's memory and the key in the forwarder's.
- **It can be revoked:** the provider answered 401 at the first request after the key was disabled in the Console, at most 12 seconds after the operator reported it. The exact delay was not measured.

A subscription token was not tried.

## Broker rules

`broker/rules.ts` decides whether one request may go to the model provider, and `broker/rules.json` holds the lists it goes by. Anything not listed is refused. Every listed field of a message, a block, a tool, a source or an inner object has to hold text, except `is_error`, which is yes or no, and those that `broker/rules.ts` names as holding an object or a list. Of the fields that hold text, only `user_id` and `effort` may be `null`. `stream` is yes or no, and `max_tokens` is a whole number up to the limit in `rules.json`. A message needs its role and its content. Which words the provider takes is left to the provider, except for the models and the types of blocks, tools and sources.

The names come from `capture/shape.json`. `broker/rules.test.ts` lists the few that are not in it and were read in the provider's docs. Two of these, the `cache_control` of a tool call and the beta value `fallback-credit-2026-06-01`, came from real Claude Code later, see "What the capture showed". For a new Claude Code release, run the captures again, merge the shapes and let that test say what is missing. Never add a tool that the provider runs.

The prices in `rules.json` are in dollars for a million tokens. They were read on 2026-12-31 on the [provider's price page](https://platform.claude.com/docs/en/about-claude/pricing), and `cacheWrite` is the one for an hour. Haiku 5.5 has a lower price for prompts up to 100,000 tokens. The table holds only the higher one, so a short prompt counts five times what it costs and a long one what it costs. The table alone can only end a run on Haiku too early. Several requests at once can still pass the budget, see "Broker lease". When a model or a price changes, read the page again and change the table, its test and this date together.

By the [provider's page](https://platform.claude.com/docs/en/build-with-claude/fallback-credit) the beta value `fallback-credit-2026-06-01` only adds fields to an answer that the safety check stopped, one of them a token. A retry that sends the token back is billed with less. While the rules refuse the token there is no credit. With one, the real bill should be smaller than the broker's count. One case is open: for a cache written for an hour the pricing page does not say who pays the difference, so this has to be settled before the rules ever let the token in. The broker also counts a stopped answer that the provider may not bill. The page names no effect on tools or on where data goes, and the request still names the model. A field with which the provider would pick another model, `fallbacks`, is refused.

Pictures and documents are not on the lists. No capture sent one, and a small file can cost many times what the broker expects from its size. So a task that makes the agent read a picture or a PDF ends in a refusal: the broker refuses the request that carries it, Claude Code stops there, and `collect` normally says `job-unfinished` with at least one in `refused`. A request over 4 MiB, which a PDF of about 3 MB makes, is not counted there. Bun turns it away with status 413 before the broker sees it, so it leaves no line in the log either, and neither does an upload that breaks off. Keep such files out of a task.

The worker holds its dummy in `ANTHROPIC_AUTH_TOKEN` for both kinds of credential. With `CLAUDE_CODE_OAUTH_TOKEN` the client sends the OAuth beta itself, and the rules refuse that. In subscription mode the broker adds it. Only an API key has been tried against the real provider, so this may still change for a subscription.

## Broker lease

`broker/lease.ts` is one run's permission to use the model. The runner opens it with a time limit, a budget, a limit on requests at once and a limit on failures in a row. It sits in memory only, so a restart leaves it closed.

- A request gets a ticket, and the most it could cost is held until the ticket is settled. While spent plus held has reached the budget, the next request is told to wait. The most it could cost is a guess by size, so when it is too low, all the requests running at once can pass the budget together.
- A request that is cut after the provider's input count came is charged that input and all the output it was allowed. One that is cut earlier is charged the guess, and that is not corrected later. So the lease also counts the model requests that the worker left before any input count, and ends with `failures` when there are `maxFailures` of them. A request that worked does not set this count back. One that failed at the provider, or that the end of the lease cut, is not in it. But a provider that stays silent until the client gives up does count, and so does an answer that only holds an error event and stays open until the client leaves. The broker sees the client leave in both cases and does not tell them from a worker that leaves on purpose. So an outage of that kind can end a lease.
- An answer counts as worked only when its input and output counts are there as whole numbers. An answer with an error status is a failure and costs nothing. Any other answer without those counts is charged like one that was cut.
- A lease that ends cuts its running requests. What they cost still counts.
- Only a model request that worked sets the count of failures back to zero. A count of tokens, which is free, does not.
- `cutOff` in the status says that work was still going on or still wanted when the lease ended.

## Broker server

`broker/main.ts` runs the broker on the gateway. At commit 14cedc7 it ran on a gateway on a real Proxmox host with a real credential. 21 allowed and forbidden requests came out as planned. The budget, the deadline and failures in a row each ended a lease, and when the service was stopped during a run, the run failed with `lease-lost`. What came after that commit has only met local stand-ins: the count of requests that the worker left, what a request that was cut is charged, and the rule on what a listed field may hold. Nobody has closed a real lease under a flood of requests or held the broker's count of the cost against a real bill.

- `broker/server.ts` takes model requests on a network port and lease commands on a local socket. It puts the gateway's credential in place of the client's and reads the cost out of each answer as it passes.
- `broker/gatectl.ts` is the one command the runner's SSH key can start: `open`, `close`, `status`, `log` or `probe`. `log` hands out the broker's lines about the run of the last lease, at most 4,000 of a kind. When there were more paid requests than that, the dearest are in it. The lines also go to the gateway's journal, `journalctl -u broker`. Of requests that were turned away it gets at most 4,000 for each lease, all kinds together. How many more there were it says when the lease ends and before the next one opens. It drops lines when very many come at once. `status` also names the address and port that `probe` calls and the hash of the files the gateway was built from. It prints one line of JSON and exits 0 when done, 2 when refused, 1 when something broke.
- `broker/probe.ts` calls one address and port and says `answered` for a connection that was made, `refused` for one that failed, and `blocked` for silence until the limit. `blocked` alone cannot tell a firewall from a device that is off. It counts for a firewall only when a control, a call to the same address and port from a place that no firewall cuts off, was `answered`. `refused` counts for neither. The file imports nothing of ours, so it can be copied to the worker alone.

## Patch gate

`gate/gate.ts` applies a worker's patch to a temporary index on a bare clone and judges the resulting tree. No returned file is written to disk as a file, though the clone does keep the new objects. `gate/cli.ts` runs it in a process of its own, which inherits no token and has 60 seconds to answer. `start` asks it about the commit of a run, see "Run a task". `publish` gives it the patch. At commit 14cedc7 the gate read 184 prepared patches that a real worker handed back, refused the 180 bad ones and passed the 4 harmless ones. One patch that real Claude Code made passed it too. That its git reads no attributes of the user or the machine came after that commit and has only been tried in the tests. `gate/refused.json` lists the names and trees the sandbox may never change.

- A path may use `A-Z a-z 0-9 . _ / -` and at most 200 characters. A file with any other name cannot be edited from the sandbox. On 2026-12-29 agent-harness-core had no such file among 518.
- A file or folder whose name starts with a dot is refused at any depth, whatever tool it belongs to. So is one named `HEAD`, in any letter case, because git takes a folder that holds that file, `objects` and `refs` for a repository, and runs commands that its config names.
- `core/claude` is refused as a whole. Agents load its rules, skills, agent definitions and templates. The push also runs `pre-push` from `core/claude/hooks` with the GitHub token in its environment, so a hook written in the sandbox could read the token once it was merged. The checks before the push rely on the same hooks.
- `patterns` is refused as a whole. A rule of agent-harness-core tells agents to start a new agent system from it, and that repository lets the reviewer App alone approve a change there, so no person reads it before it is merged.
- `install/Install-Harness.ps1` and `install/Deps.ps1` are refused. In every project that has the harness installed, a hook runs them at the start of a session from the operator's own checkout and shows the agent what they report.
- The names on the list are those that agents load on their own. A file that a target's `CLAUDE.md` pulls in with `@path`, that one of its session hooks prints or that its settings name is not found by the gate, so add it to `trees` by hand. On 2026-12-29 agent-harness-core had no `CLAUDE.md`, and its hooks showed nothing else from the repository than what is on the list. A patch may change its `README.md` and `CONTRIBUTING.md`, which the reviewer reads as text of lower trust.
- A file or folder named `node_modules` is refused at any depth. Bun takes a package from the nearest one, so `test/node_modules/x` would load in place of the installed `x`.
- `test/preload-allowlist.ts` is refused because Bun runs it before every test in agent-harness-core, so an edit there could turn any check green.
- The gate reads every `bunfig.toml`, `package.json`, `tsconfig.json` and `jsconfig.json` in the commit that the patch goes onto, at any depth. It stops when one cannot be read or has a key that `settings` in `gate/refused.json` does not list. A patch cannot change these files, but many of their keys send Bun to a file that it can write. With Bun 1.3.14, `extends`, `paths`, `baseUrl` and `jsxImportSource` in `tsconfig.json`, `imports`, `exports` and `main` in `package.json`, and `test.root`, `loader` and `define` in `bunfig.toml` all changed what a check loads or runs. Before you add a key to the list, find out where it can point. `scripts` is on it, because a check command cannot run one, see "Run a task". When a listed script does, list the files that it runs as well.
- The commit that the patch goes onto may hold only plain files, executable or not. A link or a submodule anywhere stops the gate, because a link at a protected name shows the text of a file that a patch may change. On 2026-12-29 agent-harness-core had neither.
- A `.gitattributes` in the commit stops the gate when it sets anything but the `attributes` in `gate/refused.json`. The check runs on what `git archive` writes, and `export-ignore`, for example, keeps a file out of that and leaves it in the merge.
- The gate compares names only between the commit that the first round started from and the new tree. When somebody moves a file into a refused folder on the default branch after that commit, git's merge follows the move and puts the sandbox's edit there, while the pull request still shows the old path, so look at the open runs and sandbox pull requests before you merge such a move.
- A committed `.env` file that Bun reads stops the gate too, because `NODE_PATH` in it sends an import to any folder.
- The gate looks closer at one key, `preload` in `bunfig.toml`. It stops when a `preload` there names a file that `gate/refused.json` does not cover. Add such a file to `trees`, in lower case, and write its exact name with `./` in front in `bunfig.toml`. What a preloaded file imports is not looked at, so add those files to `trees` by hand. A `--preload` in the check command is refused, see "Run a task". On 2026-12-29 the preloaded file of agent-harness-core imported only Node's own modules.
- An added line may hold no control, format or other invisible character except a tab, no private-use character, no blank braille pattern (U+2800) and no space other than the plain one. A line that already holds one of these cannot be edited from the sandbox, only deleted. On 2026-12-29 agent-harness-core had 10 such lines. Three hold private-use characters, all in `account/claude`, which is refused anyway, and none holds an unusual space.
- A check file may not change. Neither may a path that contains a check file's path, because `bun test a/b.test.ts` also runs `x/a/b.test.ts`. Write `./a/b.test.ts` in a check command, which runs that one file. In the list of check files the name has no `./`, and an entry that matches no file stops the gate.
- A green check is no proof against code that wants to deceive. The code under test runs in the same process as the test, so with one `process.exit(0)` it ends the run with success, and it can put another `expect` in place. Neither the gate nor CI, which runs the same tests, notices that. Only somebody who reads the change does.
- In a later round, files that earlier rounds changed are judged against the new check files too. Such a file may be a check file only when it is listed by its own name. An entry for a whole folder is refused if an earlier round changed something in that folder, until each of those files is listed as well. A file that was deleted there cannot be listed, so then list the folder's files one by one.
- A file that Bun could load in place of a check file may not be added or deleted, such as `h.ts` when `h/index.ts` or `h.js/index.ts` is listed. Letter case does not matter there: `H` stands in for `h.ts` too. An edit of such a file passes, so list the file that the check really loads.
- For a new version of Bun, run `bun tools/sandbox/gate/resolver-probe.ts` with it on Linux and on Windows. It repeats the runs behind the rules for `node_modules` and for files that load in place of others, and prints every case that gets past the gate. It does not repeat the runs for snapshots, `preload` and the settings keys.
- The snapshot file of a check file may not be added, changed or deleted either. `bun test` reads what `a.test.ts` expects from `__snapshots__/a.test.ts.snap` beside it. A snapshot file that an earlier round added has to be listed by its own name, like the test itself.
- The process of its own keeps tokens out of what the gate inherits, and nothing more. It runs as the operator, like its caller. If a crafted patch got git to run code, nothing would stop that code from reading the caller's environment or memory, or what is stored on the machine, such as a login file by its full path. Today only this makes it less likely: a patch over the caller's size limit or with a binary section never reaches git, the git settings of the user and the machine are off, and git starts no other program to show a diff. git is the version that the operator's machine has. Nothing here checks it, so keep it up to date. An account or a machine of its own for the gate would close this, and neither is built.
- The gate answers `patch-unreadable` for a patch git cannot read or that does not fit the commit. When the gate stops, breaks or runs out of time, there is no answer, and `runGateChild` in `gate/cli.ts` gives its caller `patch-unreadable` in that place. So `publish` does not end the run for it.
