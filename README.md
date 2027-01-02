# agent-gate

Tools that stand between an AI coding agent and the things it can change.

**Status:** the sandbox is built and has done one complete run on real machines with a real model, up to a collected and accepted result. It has not published a real pull request yet.

| Part | What it is for | State |
|---|---|---|
| Sandbox | Runs an unattended agent in a virtual machine that holds no credentials and can reach almost nothing. Only a checked patch can be published. | Built, real runs done, first real pull request pending. See [tools/sandbox](tools/sandbox/README.md) and the [register of security controls](docs/security-controls.md) |
| Reviewer | Reviews pull requests, then approves or requests changes. | Lives in [agent-harness-core](https://github.com/Cringely/agent-harness-core/tree/master/tools/pr-review). Moves here when a third repository needs it |
| Publish tool | Opens issues and pull requests, and merges reviewed ones. | Lives in [agent-harness-core](https://github.com/Cringely/agent-harness-core/tree/master/tools/publish). Moves with the reviewer |

The approved sandbox design is in agent-harness-core: [agent sandbox: dedicated VM design](https://github.com/Cringely/agent-harness-core/blob/master/docs/superpowers/specs/2026-12-22-agent-sandbox-design.md).

MIT licensed. See `LICENSE`.
