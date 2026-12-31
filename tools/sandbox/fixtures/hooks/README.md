# Hook fixtures

Test fixtures, not installed hooks. They are `pre-commit`, `commit-msg`, `pre-push` and `identity-patterns.sh` from `core/claude/hooks` in agent-harness-core at bb50244ced89f4c20fc330210d4b18eb76c03171, byte for byte. `checks.test.ts` runs them, because CI has no clone of that repository.

The runner uses the hooks of the operator's own clone, never these. Do not edit them. When a hook changes there, copy it again and put the new commit here.
