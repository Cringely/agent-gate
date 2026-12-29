# Sandbox

For running an unattended agent in a virtual machine that holds no credential and reaches only a model broker. **It is not usable yet.** There is no broker, patch gate, runner or machine image.

What is here now:

- `capture/` records what Claude Code sends, so that the broker's rules can be written from it. `capture/shape.json` is the merged result of the runs below.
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
- The out dir must not exist yet. The script makes it.
- The turn limit is 6. `sudo TURNS=1 ...` changes it.

| Scenario | What the server answers |
|---|---|
| `bash` | A Bash call, then text |
| `subagent` | A call of the agent tool, then text |
| `subagent-fable` | The same, asking for the `fable` model |
| `websearch` | A WebSearch call, then text |
| `count-missing` | As `bash`, with 404 on `count_tokens` |
| `status-400`, `status-401`, `status-403`, `status-429`, `status-529` | That status every time, with `x-should-retry: false` |

The out dir gets `shape.json`, `claude.jsonl`, `claude.err` and `exit`. Its `requests` folder gets one `<n>.json` per request and `connect.log`. `shape.json` holds names and no values. Treat every other file as private and keep it out of every repository: the requests hold a system prompt.

## What the capture showed

Claude Code 2.1.358 on Linux x64, 2026-12-29, a dummy credential, 35 requests. Opus 5.6, Sonnet 5.6, Haiku 5.5, every scenario above, and three runs with the agent-harness-core payload installed.

- **Endpoint:** only `POST /v1/messages?beta=true`. `count_tokens` was never called.
- **Beta values:** the same three for every model. `CLAUDE_CODE_OAUTH_TOKEN` adds `oauth-2025-04-20`.
- **Tools:** none that the provider runs. WebSearch was not in the list, and asking for it sent no such tool.
- **Refusals:** 401, 403, 429 and 529 end the run after one request when the answer says not to retry. 400 costs one more request. All of them exit 1.
- **Turn limit:** a run stopped by it exits 1.
- **Subagents:** they send `x-claude-code-agent-id`. The `fable` alias asked for `claude-fable-5-2`, so `claude.env` now points it at an allowed model.
- **Payload:** it added no field, header or beta value. Its plugins look up a name through DNS, which got no answer.
- **Identifiers:** `metadata.user_id` holds a device id, a session id and an account id field. The account id is empty with a dummy.

Not seen, because the scripted answers never cause them: thinking blocks sent back, images, documents, and a conversation long enough to be compacted.
