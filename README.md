# agent-gate

Tools that stand between an AI coding agent and the things it can change.

**Status:** the sandbox is built, and its first real run is pending. So far it has only met local stand-ins, and no machine has been built on a real host.

| Part | What it is for | State |
|---|---|---|
| Sandbox | Runs an unattended agent in a virtual machine that holds no credentials and can reach almost nothing. Only a checked patch can be published. | Built, first real run pending. See [tools/sandbox](tools/sandbox/README.md) and the [register of security controls](docs/security-controls.md) |
| Reviewer | Reviews pull requests, then approves or requests changes. | Lives in [agent-harness-core](https://github.com/Cringely/agent-harness-core/tree/master/tools/pr-review). Moves here when a third repository needs it |
| Publish tool | Opens issues and pull requests, and merges reviewed ones. | Lives in [agent-harness-core](https://github.com/Cringely/agent-harness-core/tree/master/tools/publish). Moves with the reviewer |

The approved sandbox design is in agent-harness-core: [agent sandbox: dedicated VM design](https://github.com/Cringely/agent-harness-core/blob/master/docs/superpowers/specs/2026-12-22-agent-sandbox-design.md).

MIT licensed. See `LICENSE`.
