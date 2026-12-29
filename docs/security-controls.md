# Security control register

The security controls of this repository. A reviewer of a security-bearing change checks it against this list as well. A missing control is a gap in the list, not a reason to skip a check. Each row gives what the control holds, the files that carry it out and the tests that pin it.

A change that adds, moves or retires a control edits its row in the same change. Paths are relative to the repository root.

| Control | Invariant | Implementing files | Pinning tests |
|---|---|---|---|
| Broker rules | A request may go to the model provider only if its endpoint, headers, beta values, model and field, tool, block and source names are all on the lists. Provider-run tools, MCP servers, addresses, stored files, Fable models, a repeated JSON key and a body over the size limit are refused. The client's own credential is dropped, and the body is never edited. Tool inputs, tool schemas, citations and `caller` are not looked into. Every listed name was captured or is declared in the test as read in the provider's docs. No broker calls this check yet. | `tools/sandbox/broker/rules.ts`, `tools/sandbox/broker/rules.json`, `tools/sandbox/json.ts` | `tools/sandbox/broker/rules.test.ts`, `tools/sandbox/json.test.ts` |
| Broker lease | Nothing may go to the model provider unless a lease is open. There is one lease at a time and a restart leaves it closed. The deadline, the budget, too many failures in a row, a provider-run tool in an answer or the runner's own close ends it and cuts the running requests. What running requests could still cost counts against the budget, so a run can pass its budget by one request at most, as long as the worst case the caller gives is not too low. An answer from an earlier lease does not touch the current one. The gateway refuses lease settings over its own limits. No broker calls this yet. | `tools/sandbox/broker/lease.ts` | `tools/sandbox/broker/lease.test.ts` |
