# Contributing

- Every change reaches `master` through a pull request. Nobody pushes to `master` directly.
- Issues and pull requests are opened, and pull requests merged, with the publish tool in agent-harness-core (`tools/publish/README.md` there).
- This repository is public. Host names, addresses, VM IDs, and machine or service account names never appear in a file, commit message, issue or pull request. They live in an operator-held config file outside every checkout. Secrets never appear either, and never go in that config file. The public GitHub handle is fine.
- A change that can refuse something lands with a test that shows the refusal.
- Run `bun test` before committing. CI runs the tests in `test/` and `tools/sandbox/` again on Linux, with the Gitleaks scan, and both must pass before a merge. A test file belongs into one of these two folders.
- A commit message says why the change was needed and which alternative was rejected.
- The reviewer App's approval is meant to merge a change on its own only outside the paths in `.github/CODEOWNERS`. A change to those paths, or one the App cannot approve by design, is merged on the operator's order, with a comment that says why.
- Code copied from agent-harness-core keeps its comments, edited where a fact belongs to agent-harness-core and not to this repository. An issue number in such a file means an issue there.
- GitHub Issues is the only work queue. No backlog, roadmap or TODO file.
- The living document is `README.md`. Every pull request body carries one line about it, in one of these forms:

      Docs: README still accurate: <what was checked>
      Docs: README updated: <what changed>
