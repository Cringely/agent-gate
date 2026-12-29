# Sandbox

For running an unattended agent in a virtual machine that holds no credential and reaches only a model broker. **It is not usable yet.** There is no broker, patch gate, runner or machine image.

What is here now:

- `capture/` records what Claude Code sends, so that the broker's rules can be written from it.
- `image/claude.env` and `image/claude.args` are the environment and flags that the capture and the worker image share.
- `codes.ts`, `errors.ts` and `json.ts` are shared by the later parts.
- `fakes.ts` holds local stand-ins for outside services, for tests.

## Run a capture

A capture runs a real Claude Code binary against a local server, inside a network namespace with no route out, with a dummy credential. It needs Linux, root, `/usr/local/bin/bun`, `ip`, `runuser`, `pkill` and `strace`.

```bash
sudo <checkout>/tools/sandbox/capture/run.sh <claude binary> <model> <out dir> <scenario> ANTHROPIC_AUTH_TOKEN [home to copy] [work folder to copy]
```

The fifth argument names the variable that holds the dummy.

- Give every path in full, because the script changes folder part way.
- The script runs Claude Code as the user `capture` and creates it if needed. That user must be able to read the checkout, the binary, bun and the folder you start from.
- Use a new out dir for each run.
- The turn limit is 6. `sudo TURNS=1 ...` changes it.

| Scenario | What the server answers |
|---|---|
| `bash` | A Bash call, then text |
| `subagent` | A call of the agent tool, then text |
| `subagent-fable` | The same, asking for the `fable` model |
| `websearch` | A WebSearch call, then text |
| `count-missing` | As `bash`, with 404 on `count_tokens` |
| `status-400`, `status-401`, `status-403`, `status-429`, `status-529` | That status every time, with `x-should-retry: false` |

The out dir gets one `<n>.json` per request, `shape.json`, `claude.jsonl`, `claude.err`, `connect.log` and `exit`. `shape.json` holds names and no values. Treat every other file as private and keep it out of every repository: the requests hold a system prompt.
