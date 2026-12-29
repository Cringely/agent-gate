# Sandbox

For running an unattended agent in a virtual machine that holds no credential and reaches only a model broker. **It is not usable yet.** There is no broker, patch gate, runner or machine image.

What is here now:

- `capture/` records what Claude Code sends, so that the broker's rules can be written from it. `capture/shape.json` is the merged result of the runs below.
- `image/claude.env` and `image/claude.args` are the environment and flags that the capture and the worker image share.
- `image/worker-setup.sh` builds the worker, and `image/sbx` runs a job on it. See "The worker image".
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

## The host scripts

Everything in `host/` is for the Proxmox host. The files hold names such as `@WORKER_ID@` and do not work as they are. Copy `host/host.env.example` to a folder outside every checkout, put the real values in, and run `bun tools/sandbox/host/render.ts <host.env> <new folder>`. The result names the host, so it stays out of every repository.

`preflight.sh` goes to the host on stdin and writes nothing there. The others need the whole rendered folder at `/root/sandbox`, with the administrator's public key beside them as `admin.pub`. Start them with `bash`. Each one's first lines say what it does. The order is `net-up.sh`, then for each machine `vm-build.sh`, its setup script from `image/` and `vm-finish.sh`, then `api-token.sh`, `host-watch.sh start-gateway` and `host-watch.sh timer-on`.

They print `OK` or `STOP` and no name or address of the host, except that `preflight.sh` gives the numbers of guests to restart and `api-token.sh` ends with the token's rights. What Proxmox itself printed is in `host.log` in that folder. `host-watch.sh` compares the machines' firewall files and the host's own rule with the rendered ones, so a change has to be made in both places. After a render with another machine number or bridge, run `net-down.sh` and `net-up.sh` again.

## Run a capture

A capture runs a real Claude Code binary against a local server, inside a network namespace with no route out, with a dummy credential. It needs Linux, root, `/usr/local/bin/bun`, `ip`, `runuser`, `pkill` and `strace`.

```bash
sudo <checkout>/tools/sandbox/capture/run.sh <claude binary> <model> <out dir> <scenario> ANTHROPIC_AUTH_TOKEN [home to copy] [work folder to copy]
```

The fifth argument names the variable that holds the dummy.

- Give every path in full, because the script changes folder part way.
- The script runs Claude Code as the user `capture` and creates it if needed. That user must be able to read the checkout, the binary, bun and the folder you start from.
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

The out dir gets `shape.json`, `claude.jsonl`, `claude.err` and `exit`. Its `requests` folder gets `<n>.json` for each request, `<n>.body` with the body exactly as sent, and `connect.log`. `shape.json` holds names and no values. Treat every other file as private and keep it out of every repository: the requests hold a system prompt.

## What the capture showed

Claude Code 2.1.358 on Linux x64, 2026-12-29, a dummy credential, 18 runs, 34 requests: Opus 5.6, Sonnet 5.6, Haiku 5.5, a turn limit of 1, every scenario above, and two runs with the agent-harness-core payload installed.

- **Endpoint:** only `POST /v1/messages?beta=true`. `count_tokens` was never called.
- **Beta values:** the same three for every model. `CLAUDE_CODE_OAUTH_TOKEN` adds `oauth-2025-04-20`, and one more tool, `RemoteTrigger`.
- **Tools:** none that the provider runs. WebSearch was not in the list, and asking for it sent no such tool.
- **Roles:** `user`, `assistant` and also `system` inside `messages`. A role check that forgets the last one would refuse every request.
- **Refusals:** 401, 403, 429 and 529 end the run after one request when the answer says not to retry. 400 costs one more request. All of them exit 1.
- **Turn limit:** a run stopped by it exits 1.
- **Subagents:** they send `x-claude-code-agent-id`. The `fable` alias asks for a Fable model by default, so `claude.env` points it at Opus.
- **Payload:** neither the main agent nor a subagent sent a new field, header or beta value. Something in it looks up a name through DNS, and the lookup failed.
- **Identifiers:** `metadata.user_id` holds a device id, a session id, an account id and the entry point. The account id is empty with a dummy.

Not seen, because the scripted answers never cause them: thinking blocks sent back, images, documents, and a conversation long enough to be compacted. Every run used the default effort, `medium`.
