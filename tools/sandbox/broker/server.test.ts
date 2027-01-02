import { heapStats } from "bun:jsc";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { FakeProvider, messageStream } from "../fakes";
import { Lease } from "./lease";
import { LINE_CODES, RunLog, type RequestLine } from "./log";
import { RULES } from "./rules";
import { SERVER, brokerFetch, controlFetch, parseConfig, type BrokerOptions } from "./server";

const MODEL = Object.keys(RULES.models)[0]!;
const ARGS = { run: "a".repeat(12), minutes: 60, budgetUsd: 1, maxInFlight: 2, maxFailures: 3 };
const FILES = "0a".repeat(32);
const SECRET = ["planted", "credential"].join("-");
let provider: FakeProvider, lease: Lease, log: RequestLine[], untouched: boolean;
beforeEach(() => { provider = new FakeProvider(); lease = new Lease(); log = []; untouched = false; });
afterEach(async () => {
  // The runner takes no other word.
  for (const { code } of log) expect(LINE_CODES).toContain(code);
  await provider.close(untouched ? "untouched" : "called");
});

const broker = (o: Partial<BrokerOptions> = {}) => brokerFetch({ rules: RULES, lease, upstream: provider.url, kind: "api-key", secret: SECRET, log: (e) => log.push(e), ...o });
const post = (body: object = {}, headers: Record<string, string> = {}) =>
  new Request("http://broker/v1/messages?beta=true", {
    method: "POST", headers: { "content-type": "application/json", "anthropic-version": "2023-06-01", ...headers },
    body: JSON.stringify({ model: MODEL, max_tokens: 100, stream: true, messages: [{ role: "user", content: "secret prompt" }], ...body }),
  });

test("another key in the request is not used, and the real one is", async () => {
  lease.open(ARGS);
  const res = await broker()(post({}, { "x-api-key": "attacker", authorization: "Bearer attacker" }));
  expect(res.status).toBe(200);
  expect(await res.text()).toContain("message_stop");
  expect(provider.seen[0]!.headers.get("x-api-key")).toBe(SECRET);
  expect(provider.seen[0]!.headers.get("authorization")).toBeNull();
});
test("subscription mode sends a bearer token and the capability value", async () => {
  lease.open(ARGS);
  await (await broker({ kind: "subscription", rules: { ...RULES, oauthBeta: "example-2025-01-01" } })(post())).text();
  expect(provider.seen[0]!.headers.get("authorization")).toBe(`Bearer ${SECRET}`);
  expect(provider.seen[0]!.headers.get("anthropic-beta")).toContain("example-2025-01-01");
});
test("the body is forwarded byte for byte, always as JSON", async () => {
  lease.open(ARGS); const req = post({}, { "content-type": "text/plain" }); const sent = await req.clone().text();
  await (await broker()(req)).text();
  expect(provider.seen[0]!.body).toBe(sent);
  expect(provider.seen[0]!.headers.get("content-type")).toBe("application/json");
});
test("a closed lease never reaches the provider, and says not to retry", async () => {
  untouched = true;
  const res = await broker()(post());
  expect(res.status).toBe(RULES.refusalStatus);
  expect(res.headers.get("x-should-retry")).toBe("false");
});
test("a provider tool never reaches the provider and counts as a refusal", async () => {
  untouched = true; lease.open(ARGS);
  await broker()(post({ tools: [{ type: "web_search_20260209", name: "w" }] }));
  expect(lease.status().refused).toBe(1);
});
test("spend is the last usage at list price, cache included", async () => {
  lease.open(ARGS);
  provider.respond = (b) => messageStream(b.model, { type: "text", text: "x" }, { output_tokens: 10, cache_read_input_tokens: 1000, cache_creation_input_tokens: 500 });
  await (await broker()(post())).text();
  const p = RULES.models[MODEL]!;
  expect(lease.status().spentMicroUsd).toBeCloseTo(100 * p.input + 1000 * p.cacheRead + 500 * p.cacheWrite + 10 * p.output);
  expect(lease.status().succeeded).toBe(1);
});
test("a second large request waits until the first has ended", async () => {
  lease.open(ARGS); const large = { max_tokens: 100_000 };
  const first = await broker()(post(large));
  expect((await broker()(post(large))).status).toBe(429);
  await first.text();
  expect((await broker()(post(large))).status).toBe(200);
});
test("a request with a large body holds what its size could cost", async () => {
  lease.open(ARGS); const price = RULES.models[MODEL]!.cacheWrite;
  const first = await broker()(post({ messages: [{ role: "user", content: "a".repeat(Math.ceil((3 * 1_000_000) / price)) }] }));
  expect((await broker()(post())).status).toBe(429);
  await first.text();
  expect((await broker()(post())).status).toBe(200);
});
test("a stream that breaks off is charged at the most it could cost and is a failure", async () => {
  lease.open({ ...ARGS, budgetUsd: 100 });
  provider.respond = () => new Response('event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":1,"output_tokens":1}}}\n\n', { headers: { "content-type": "text/event-stream" } });
  await (await broker()(post())).text();
  expect(lease.status().spentMicroUsd).toBeGreaterThanOrEqual(100 * RULES.models[MODEL]!.output);
  expect(lease.status()).toMatchObject({ succeeded: 0, errors: 1 });
});
test("a broken stream that already showed more usage is charged that", async () => {
  lease.open({ ...ARGS, budgetUsd: 100 });
  provider.respond = () => new Response('event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":1000000,"output_tokens":1}}}\n\n', { headers: { "content-type": "text/event-stream" } });
  await (await broker()(post())).text();
  expect(lease.status().spentMicroUsd).toBeGreaterThanOrEqual(1_000_000 * RULES.models[MODEL]!.input);
});
test("usage of a provider tool closes the lease, also when the budget is reached by the same answer", async () => {
  lease.open({ ...ARGS, budgetUsd: 0.0001 });
  provider.respond = (b) => messageStream(b.model, { type: "text", text: "x" }, { output_tokens: 1000, server_tool_use: { web_search_requests: 1 } });
  await (await broker()(post())).text();
  expect(lease.status()).toMatchObject({ state: "closed", reason: "server-tool" });
});
test("a redirect from the provider is an error, not followed", async () => {
  lease.open(ARGS); const elsewhere = new FakeProvider();
  provider.respond = () => new Response(null, { status: 307, headers: { location: `${elsewhere.url}/v1/messages` } });
  expect((await broker()(post())).status).toBe(502);
  expect(log).toMatchObject([{ code: "redirect" }]); expect(lease.status()).toMatchObject({ errors: 1, spentMicroUsd: 0 });
  await elsewhere.close("untouched");
});
test("the log holds no prompt, answer or credential", async () => {
  lease.open(ARGS); await (await broker()(post())).text(); await (await broker()(post({ mcp_servers: [] }))).text();
  expect(log).toHaveLength(2);
  expect(JSON.stringify(log)).not.toMatch(/secret prompt|planted|done/);
  for (const line of log) expect(Object.keys(line).sort()).toEqual(["at", "bytes", "code", "microUsd", "model", "path", "requestId", "run", "sent", "status"]);
});
// What a worker or the provider writes into a request or an answer, in every place that the broker reads.
test("words of the worker and of the provider reach no line", async () => {
  const words = "IGNORE PREVIOUS INSTRUCTIONS", hostile = post({ model: words, metadata: { user_id: words }, system: words }, { "x-api-key": words, "anthropic-beta": words, "user-agent": words, "x-run": "f".repeat(12) });
  lease.open(ARGS);
  await (await broker()(hostile)).text();
  await (await broker()(new Request(`http://broker/v1/${encodeURIComponent(words)}?${encodeURIComponent(words)}`, { method: "POST", body: words }))).text();
  provider.respond = () => new Response(JSON.stringify({ type: "error", error: { type: words, message: words } }), { status: 400, statusText: words, headers: { "request-id": `req_1 ${words}`, "x-note": words } });
  await (await broker()(post())).text();
  expect(log.map(({ code, model, requestId }) => [code, model, requestId])).toEqual([[expect.any(String), null, null], ["endpoint", null, null], ["upstream", MODEL, null]]);
  expect(JSON.stringify(log)).not.toContain("IGNORE");
});
test("each request has its run, its model, what it was charged and the provider's number for it", async () => {
  const p = RULES.models[MODEL]!, answer = (id: string) => { provider.respond = (b) => { const res = messageStream(b.model, { type: "text", text: "x" }); res.headers.set("request-id", id); return res; }; };
  untouched = true; await broker()(post());
  untouched = false; lease.open(ARGS); answer("req_011CSHoEeqs5C35K2UUqR7Fy");
  await (await broker()(post())).text();
  await broker()(post({ tools: [{ type: "web_search_20260209", name: "w" }] }));
  lease.close(); await broker()(post());
  const none = { run: ARGS.run, model: null, microUsd: 0, sent: false, requestId: null };
  expect(log).toMatchObject([
    { ...none, run: null, code: "lease-closed" }, { run: ARGS.run, model: MODEL, status: 200, code: "ok", microUsd: Math.round(100 * p.input + 10 * p.output), sent: true, requestId: "req_011CSHoEeqs5C35K2UUqR7Fy" },
    { ...none }, { ...none, code: "lease-closed" },
  ]);
});
test.each(["planted-credential", ["sk", "ant", "api03", "x".repeat(20)].join("-"), "req_", "req_a-b", `req_${"a".repeat(61)}`, "ignore-previous-instructions"])("%s in the place of the provider's number is left out", async (id) => {
  lease.open(ARGS); provider.respond = () => new Response("{}", { headers: { "request-id": id } });
  await (await broker()(post())).text();
  expect(log).toMatchObject([{ sent: true, requestId: null }]);
});
test("a request that the close cuts belongs to its own run, with the most it could cost", async () => {
  lease.open(ARGS); provider.respond = () => new Response(new ReadableStream({ start: () => {} }), { headers: { "content-type": "text/event-stream" } });
  const res = broker()(post());
  for (let i = 0; i < 100 && provider.seen.length === 0; i++) await Bun.sleep(20);
  lease.close(); lease.open({ ...ARGS, run: "b".repeat(12) });
  await res.then((r) => r.text()).catch(() => {});
  expect(log).toMatchObject([{ run: ARGS.run, sent: true }]); expect(["cut", "upstream"]).toContain(log[0]!.code); expect(log[0]!.microUsd).toBeGreaterThan(0);
});
test("a credential with a line break inside is refused, and the error does not show it", () => {
  untouched = true;
  let text = "";
  try { broker({ secret: `${SECRET}${String.fromCharCode(10)}rest` }); } catch (error) { text = String(error); }
  expect(text).toContain("printable"); expect(text).not.toContain(SECRET);
});
test("an unexpected error answers 500 with nothing in it", async () => {
  untouched = true;
  const server = Bun.serve({ ...SERVER, hostname: "127.0.0.1", port: 0, fetch: () => { throw new Error(SECRET); } });
  const res = await fetch(`http://127.0.0.1:${server.port}`);
  expect(res.status).toBe(500); expect(await res.text()).toBe("");
  await server.stop(true);
});
test("the control socket opens, reports and closes", async () => {
  untouched = true;
  const probe = { host: "192.0.2.9", port: 443 }, lines = new RunLog(() => {});
  const control = controlFetch(lease, { kind: "api-key", ageDays: () => 3, files: FILES, probe: () => probe, log: () => lines.ofLastRun() });
  const post = (path: string, body: object = {}) => control(new Request(`http://x/${path}`, { method: "POST", body: JSON.stringify(body) }));
  expect(await (await post("open", ARGS)).json()).toMatchObject({ state: "open" });
  expect((await post("open", ARGS)).status).toBe(409);
  expect(await (await control(new Request("http://x/status"))).json()).toMatchObject({ state: "open", gatewayAgeDays: 3, kind: "api-key", files: FILES, probe });
  expect(await (await post("close")).json()).toMatchObject({ state: "closed", reason: "runner" });
  lines.add({ at: "2026-12-30T00:00:00.000Z", run: ARGS.run, lease: "open", reason: null, microUsd: 0 });
  expect(await (await control(new Request("http://x/log"))).json()).toEqual({ run: ARGS.run, left: 0, lines: lines.ofLastRun().lines });
  expect((await post("log")).status).toBe(404);
  expect((await post("reopen", ARGS)).status).toBe(404);
});

// A request with a body that never ends.
const endless = () => new Request("http://broker/v1/messages?beta=true", { method: "POST", body: new ReadableStream({ start: (c) => c.enqueue(new Uint8Array(1)) }) });
test("a closed lease and a ninth upload are answered without waiting for the body", async () => {
  untouched = true;
  expect((await broker()(endless())).status).toBe(RULES.refusalStatus);
  lease.open(ARGS); const fetch = broker();
  for (let i = 0; i < 8; i++) void fetch(endless());
  expect((await fetch(endless())).status).toBe(429);
  expect(log.map((e) => e.code)).toEqual(["lease-closed", "busy"]);
});
test("uploads that never finish give their places back, and do not count against a later lease", async () => {
  lease.open(ARGS); const fetch = broker({ readMs: 50 });
  const stuck = Array.from({ length: 8 }, () => fetch(endless()));
  lease.close(); lease.open({ ...ARGS, run: "b".repeat(12) });
  expect((await fetch(post())).status).toBe(429);
  for (const res of await Promise.all(stuck)) expect(res.status).toBe(RULES.refusalStatus);
  expect(log.filter((e) => e.code === "slow-body")).toHaveLength(8);
  expect(lease.status()).toMatchObject({ state: "open", refused: 0, errors: 0 });
  const res = await fetch(post()); expect(res.status).toBe(200); await res.text();
});
test("an upload that never finishes also loses its connection, while an answer with a longer silence stays whole", async () => {
  lease.open(ARGS);
  const whole = await messageStream(MODEL, { type: "text", text: "x" }).bytes();
  provider.respond = () => new Response(new ReadableStream({ async start(c) { c.enqueue(whole.slice(0, 50)); await Bun.sleep(12_000); c.enqueue(whole.slice(50)); c.close(); } }), { headers: { "content-type": "text/event-stream" } });
  const server = Bun.serve({ ...SERVER, hostname: "127.0.0.1", port: 0, fetch: broker({ readMs: 1000 }) });
  const long = fetch(new Request(`http://127.0.0.1:${server.port}/v1/messages?beta=true`, post())).then((res) => res.text());
  let said = ""; const gone = Promise.withResolvers<string>();
  const client = await Bun.connect({ hostname: "127.0.0.1", port: server.port!, socket: { data(_, chunk) { said += chunk; }, close() { gone.resolve("closed"); } } });
  client.write("POST /v1/messages?beta=true HTTP/1.1\r\nhost: broker\r\ncontent-length: 4194304\r\n\r\n{");
  expect(await Promise.race([gone.promise, Bun.sleep(11_000).then(() => "open")])).toBe("closed");
  expect(said).toStartWith(`HTTP/1.1 ${RULES.refusalStatus} `);
  expect(await long).toContain("message_stop");
  expect(lease.status()).toMatchObject({ state: "open", succeeded: 1, errors: 0, refused: 0 });
  await server.stop(true);
}, 30_000);
test("main.ts lets Bun read no more of a body than the rules allow", () => {
  untouched = true;
  // main.ts reads files that only the gateway has and starts servers, so a child runs it with both replaced.
  const child = Bun.spawnSync([process.execPath, "-e", `
    import * as fs from "node:fs"; import { mock } from "bun:test";
    const real = { ...fs }, served = [];
    const files = { "/etc/sandbox-broker/config.json": ${JSON.stringify(JSON.stringify(CONFIG))}, "/etc/sandbox-broker/credential": "dummy" };
    mock.module("node:fs", () => ({ ...real, readFileSync: (path, ...rest) => files[path] ?? real.readFileSync(path, ...rest) }));
    Bun.serve = (options) => { served.push(options); };
    await import("./main.ts");
    console.log(JSON.stringify(served.filter((o) => o.port === ${CONFIG.port}).map((o) => o.maxRequestBodySize ?? null)));
    process.exit(0);
  `], { cwd: import.meta.dir });
  expect(child.stdout.toString().trim()).toBe(JSON.stringify([RULES.maxBodyBytes]));
});
test("ten requests one after the other all get through", async () => {
  lease.open(ARGS); const fetch = broker();
  for (let i = 0; i < 10; i++) { const res = await fetch(post()); expect(res.status).toBe(200); await res.text(); }
});
test("a provider that hangs up without an answer is a failure, charged at the most it could cost", async () => {
  untouched = true; lease.open(ARGS);
  const gone = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data(socket) { socket.end(); } } });
  expect((await broker({ upstream: `http://127.0.0.1:${gone.port}` })(post())).status).toBe(502);
  expect(lease.status().spentMicroUsd).toBeGreaterThanOrEqual(100 * RULES.models[MODEL]!.output);
  expect(lease.status().errors).toBe(1);
  gone.stop(true);
});
test("a provider that drops the connection in the middle of an answer is a failure, and its place is free again", async () => {
  lease.open({ ...ARGS, budgetUsd: 100, maxInFlight: 1 });
  // The final usage has come, so only the drop itself tells that the answer is not whole.
  const event = 'data: {"type":"message_delta","usage":{"input_tokens":1,"output_tokens":1}}\n\n';
  const dropping = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { async data(socket) {
    socket.write(`HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\ntransfer-encoding: chunked\r\n\r\n${event.length.toString(16)}\r\n${event}\r\n`);
    await Bun.sleep(50); socket.terminate();
  } } });
  const res = await broker({ upstream: `http://127.0.0.1:${dropping.port}` })(post());
  expect(res.status).toBe(200);
  await expect(res.text()).rejects.toThrow();
  expect(lease.status()).toMatchObject({ state: "open", succeeded: 0, errors: 1 });
  expect(lease.status().spentMicroUsd).toBeGreaterThanOrEqual(100 * RULES.models[MODEL]!.output);
  expect(log).toMatchObject([{ status: 200, code: "cut" }]);
  dropping.stop(true);
  expect((await broker()(post())).status).toBe(200);
});
test("a provider that stays silent for longer than Bun's own idle limit still gets its answer through", async () => {
  untouched = true;
  // Bun reads its limit, 300 seconds by default, once per process. So a child runs with a limit of one second.
  const child = Bun.spawn([process.execPath, "-e", `
    import { Lease } from "./lease"; import { RULES } from "./rules"; import { brokerFetch } from "./server";
    const provider = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 0, fetch: async () => { await Bun.sleep(7000); return Response.json({ usage: { input_tokens: 1 } }); } });
    const upstream = "http://127.0.0.1:" + provider.port;
    const lease = new Lease(); lease.open(${JSON.stringify(ARGS)});
    const plain = fetch(upstream).then((r) => r.status, (e) => e.name);
    const ask = brokerFetch({ rules: RULES, lease, upstream, kind: "api-key", secret: "dummy", log: () => {} });
    const res = await ask(new Request("http://broker/v1/messages?beta=true", { method: "POST", body: JSON.stringify({ model: "${MODEL}", max_tokens: 1, messages: [] }) }));
    console.log(await plain, res.status);
    process.exit(0);
  `], { cwd: import.meta.dir, env: { ...process.env, BUN_CONFIG_HTTP_IDLE_TIMEOUT: "1" }, stderr: "inherit" });
  // The plain call shows that the limit was in force.
  expect((await child.stdout.text()).trim()).toBe("TimeoutError 200");
}, 30_000);
test("closing the lease cuts a running answer, and the close already holds its cost", async () => {
  lease.open(ARGS);
  provider.respond = () => new Response(new ReadableStream({ start: (c) => c.enqueue(new Uint8Array([58, 10, 10])) }), { headers: { "content-type": "text/event-stream" } });
  const res = await broker()(post());
  expect(lease.close()).toMatchObject({ cutOff: true, succeeded: 0 });
  expect(lease.status().spentMicroUsd).toBeGreaterThanOrEqual(100 * RULES.models[MODEL]!.output);
  await expect(res.text()).rejects.toThrow();
  expect(log.map((e) => e.code)).toEqual(["cut"]);
});
test("a client that leaves before the answer starts gives its place back and pays", async () => {
  lease.open({ ...ARGS, maxInFlight: 1 });
  const arrival = Promise.withResolvers<void>(), answered = Promise.withResolvers<Response>();
  provider.respond = (() => { arrival.resolve(); return answered.promise; }) as never;
  const server = Bun.serve({ ...SERVER, hostname: "127.0.0.1", port: 0, fetch: broker() });
  const client = new AbortController();
  const answer = fetch(new Request(`http://127.0.0.1:${server.port}/v1/messages?beta=true`, post()), { signal: client.signal }).catch(() => "left");
  await arrival.promise; client.abort(); expect(await answer).toBe("left");
  for (let i = 0; i < 100 && log.length === 0; i++) await Bun.sleep(20);
  expect(lease.status()).toMatchObject({ errors: 1, cutOff: false });
  expect(lease.status().spentMicroUsd).toBeGreaterThan(0);
  provider.respond = (b) => messageStream(b.model, { type: "text", text: "x" });
  expect((await broker()(post())).status).toBe(200);
  answered.resolve(new Response());
  await server.stop(true);
});
// An answer that begins, and then goes on for as long as its client stays.
const begins = (usage: object) => () => new Response(new ReadableStream({ start: (c) => c.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ type: "message_start", message: { usage } })}\n\n`)) }), { headers: { "content-type": "text/event-stream" } });
// One that says an error, no count of anything, and then stays open.
const fails = () => new Response(new ReadableStream({ start: (c) => c.enqueue(new TextEncoder().encode('event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"m"}}\n\n')) }), { headers: { "content-type": "text/event-stream" } });
// What the client does when it leaves: before the answer starts, or once the first bytes have come.
async function leave(fetch: ReturnType<typeof broker>, when: "before" | "after", body: object = {}): Promise<void> {
  const client = new AbortController(), seen = provider.seen.length, answer = fetch(new Request(post(body), { signal: client.signal }));
  if (when === "after") await (await answer).body!.getReader().read();
  else for (let i = 0; i < 100 && provider.seen.length === seen; i++) await Bun.sleep(5);
  client.abort(); await answer.catch(() => {});
}
test("a request cut after its input was seen is charged that input and all the output it could have", async () => {
  lease.open({ ...ARGS, budgetUsd: 100 }); const p = RULES.models[MODEL]!;
  provider.respond = begins({ input_tokens: 1000, cache_creation_input_tokens: 200_000, cache_read_input_tokens: null, output_tokens: 1 });
  await leave(broker(), "after", { max_tokens: 100_000 });
  expect(lease.status().spentMicroUsd).toBe(1000 * p.input + 200_000 * p.cacheWrite + 100_000 * p.output);
});
test("requests that the client leaves before any usage end the lease at the limit, also when the provider was silent or said an error, and with good ones in between", async () => {
  lease.open({ ...ARGS, budgetUsd: 100 }); const fetch = broker(), silent = () => new Response(new ReadableStream({ start: () => {} }), { headers: { "content-type": "text/event-stream" } });
  for (let i = 0; i < 3; i++) {
    expect(lease.status()).toMatchObject({ state: "open", errors: i });
    provider.respond = i === 1 ? fails : silent; await leave(fetch, i === 1 ? "after" : "before");
    if (i === 2) break;
    provider.respond = (b) => messageStream(b.model, { type: "text", text: "x" }); await (await fetch(post())).text();
  }
  expect(lease.status()).toMatchObject({ state: "closed", reason: "failures", succeeded: 2, errors: 3 });
});
test("requests left after the usage came, and those that fail at the provider, do not count toward that limit", async () => {
  lease.open({ ...ARGS, budgetUsd: 100 }); const fetch = broker(), good = async () => { provider.respond = (b) => messageStream(b.model, { type: "text", text: "x" }); await (await fetch(post())).text(); };
  const gone = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data(socket) { socket.end(); } } }), dead = broker({ upstream: `http://127.0.0.1:${gone.port}` });
  for (let i = 0; i < 4; i++) {
    provider.respond = begins({ input_tokens: 1, output_tokens: 1 }); await leave(fetch, "after"); await good();
    provider.respond = () => new Response(": x\n\n", { headers: { "content-type": "text/event-stream" } }); await (await fetch(post())).text(); await good();
    await dead(post()); await good();
  }
  expect(lease.status()).toMatchObject({ state: "open", succeeded: 12, errors: 12 });
  gone.stop(true);
});
test("a client that had already left is not forwarded", async () => {
  untouched = true; lease.open(ARGS);
  await broker()(new Request(post(), { signal: AbortSignal.abort() }));
  expect(lease.status().errors).toBe(1);
});
test("a finished request does not keep its body in memory until the lease ends", async () => {
  lease.open({ ...ARGS, budgetUsd: 100 }); const fetch = broker();
  const large = () => post({ messages: [{ role: "user", content: "a".repeat(2_000_000) }] });
  const held = async () => { provider.seen = []; Bun.gc(true); await Bun.sleep(50); Bun.gc(true); return process.memoryUsage().external; };
  const before = await held();
  for (let i = 0; i < 30; i++) await (await fetch(large())).text();
  expect(await held() - before).toBeLessThan(20_000_000);
});
test("usage split over many chunks is still read", async () => {
  lease.open(ARGS); const whole = await messageStream(MODEL, { type: "text", text: "x" }).bytes();
  provider.respond = () => new Response(new ReadableStream({ async start(c) { for (let i = 0; i < whole.length; i += 50) { c.enqueue(whole.slice(i, i + 50)); await Bun.sleep(1); } c.close(); } }), { headers: { "content-type": "text/event-stream" } });
  await (await broker()(post())).text();
  const p = RULES.models[MODEL]!;
  expect(lease.status()).toMatchObject({ succeeded: 1, spentMicroUsd: 100 * p.input + 10 * p.output });
});
test("an answer that is not a stream is charged by its usage", async () => {
  lease.open(ARGS);
  provider.respond = () => Response.json({ type: "message", usage: { input_tokens: 1000, output_tokens: 10 } });
  await (await broker()(post({ stream: false }))).text();
  const p = RULES.models[MODEL]!;
  expect(lease.status()).toMatchObject({ succeeded: 1, spentMicroUsd: 1000 * p.input + 10 * p.output });
});
test.each<[string, unknown]>([
  ["an empty object", {}], ["a list", [1, 2]], ["numbers as text", { input_tokens: "1", output_tokens: "1" }], ["other names", { input: 1, output: 1 }],
  ["no output", { input_tokens: 1 }], ["no input", { output_tokens: 1 }], ["a negative number", { input_tokens: 1, output_tokens: -1 }], ["part of a token", { input_tokens: 1.5, output_tokens: 1 }],
  ["a cached count as text", { input_tokens: 1, output_tokens: 1, cache_creation_input_tokens: "9" }],
])("an answer whose usage is %s is charged at the most it could cost and is a failure", async (_name, usage) => {
  lease.open(ARGS); provider.respond = () => Response.json({ type: "message", usage });
  await (await broker()(post({ stream: false }))).text();
  expect(lease.status()).toMatchObject({ succeeded: 0, errors: 1 }); expect(log).toMatchObject([{ status: 200, code: "cut" }]);
  expect(lease.status().spentMicroUsd).toBeGreaterThanOrEqual(100 * RULES.models[MODEL]!.output);
});
test.each<[string, object, object]>([["ends without an output count", { input_tokens: 1, output_tokens: 1 }, {}], ["has no input count", {}, { output_tokens: 1 }]])("a stream that %s is a failure as well", async (_name, first, last) => {
  lease.open(ARGS);
  provider.respond = () => new Response([{ type: "message_start", message: { usage: first } }, { type: "message_delta", usage: last }].map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
  await (await broker()(post())).text();
  expect(lease.status()).toMatchObject({ succeeded: 0, errors: 1 }); expect(log).toMatchObject([{ code: "cut" }]);
  expect(lease.status().spentMicroUsd).toBeGreaterThanOrEqual(100 * RULES.models[MODEL]!.output);
});
test.each(["099", "600", "999"])("the status %s of the provider, which no answer can carry, is a failure like another and frees its place", async (status) => {
  untouched = true; lease.open({ ...ARGS, maxInFlight: 1 });
  const odd = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data(socket) { socket.write(`HTTP/1.1 ${status} x\r\ncontent-length: 2\r\n\r\n{}`); } } });
  const res = await broker({ upstream: `http://127.0.0.1:${odd.port}` })(post());
  expect(res.status).toBe(502); expect(log).toMatchObject([{ status: 502, code: "upstream", sent: true, microUsd: 0 }]);
  expect(lease.status()).toMatchObject({ state: "open", errors: 1, spentMicroUsd: 0 }); expect(typeof lease.admit("messages", 0)).toBe("object");
  odd.stop(true);
});
test("a request whose Host header makes its address unreadable is refused with a line", async () => {
  untouched = true; lease.open(ARGS);
  const server = Bun.serve({ ...SERVER, hostname: "127.0.0.1", port: 0, fetch: broker() });
  const said = Promise.withResolvers<string>();
  const client = await Bun.connect({ hostname: "127.0.0.1", port: server.port!, socket: { data(_, chunk) { said.resolve(String(chunk)); } } });
  client.write("POST /v1/messages?beta=true HTTP/1.1\r\nhost: a b\r\ncontent-length: 2\r\n\r\n{}");
  expect(await said.promise).toStartWith(`HTTP/1.1 ${RULES.refusalStatus} `);
  expect(log).toMatchObject([{ path: "other", code: "endpoint", sent: false }]); expect(JSON.stringify(log)).not.toContain("a b");
  expect(lease.status().refused).toBe(1);
  client.end(); await server.stop(true);
});
test("counting tokens is free and not a model call", async () => {
  lease.open(ARGS);
  provider.respond = () => Response.json({ input_tokens: 7 });
  const { headers, body } = post();
  const res = await broker()(new Request("http://broker/v1/messages/count_tokens?beta=true", { method: "POST", headers, body }));
  expect(await res.json()).toEqual({ input_tokens: 7 });
  expect(lease.status()).toMatchObject({ succeeded: 0, errors: 0, spentMicroUsd: 0 });
});
test("an error of the provider is passed on, costs nothing and counts as a failure", async () => {
  lease.open(ARGS);
  provider.respond = () => Response.json({ type: "error" }, { status: 429, headers: { "retry-after": "7", "set-cookie": "a=b", "x-other": "1", "anthropic-ratelimit-requests-remaining": "0" } });
  const res = await broker()(post());
  expect(res.status).toBe(429); await res.text();
  expect([...res.headers.keys()].sort()).toEqual(["anthropic-ratelimit-requests-remaining", "content-type", "retry-after"]);
  expect(lease.status()).toMatchObject({ errors: 1, spentMicroUsd: 0 });
});
test("a path the broker does not know is not written to the log", async () => {
  untouched = true; lease.open(ARGS);
  await broker()(new Request("http://broker/secret-path", { method: "POST" }));
  expect(log).toMatchObject([{ path: "other", code: "endpoint" }]);
});
test("a control request that is not JSON or has wrong values is refused and opens nothing", async () => {
  untouched = true;
  const control = controlFetch(lease, { kind: "api-key", ageDays: () => 0, files: FILES, probe: () => ({ host: "192.0.2.9", port: 443 }) });
  for (const body of ["{", "null", JSON.stringify({ ...ARGS, budgetUsd: 1000 })]) {
    const res = await control(new Request("http://x/open", { method: "POST", body }));
    expect(res.status).toBe(409); expect(await res.json()).toEqual({ error: "bad-request" });
  }
  expect(lease.status().state).toBe("closed");
});
test("a body of 4 MiB is the largest that gets through", async () => {
  lease.open({ ...ARGS, budgetUsd: 100 });
  const sized = async (bytes: number) => { const req = post(); return new Request(req.url, { method: "POST", headers: req.headers, body: (await req.text()).padEnd(bytes) }); };
  expect((await broker()(await sized(4 * 1024 * 1024))).status).toBe(200);
  expect((await broker()(await sized(4 * 1024 * 1024 + 1))).status).toBe(RULES.refusalStatus);
  expect(log.at(-1)).toMatchObject({ code: "body-size" });
});
test("what hostile bodies need while they are checked does not add up", async () => {
  untouched = true; lease.open({ ...ARGS, maxFailures: 100 }); const fetch = broker();
  const text = `{"x":[${Array(1_000_000).fill("{}").join(",")}]}`;
  const seen: number[] = [];
  for (let i = 0; i < 4; i++) {
    await fetch(new Request("http://broker/v1/messages?beta=true", { method: "POST", body: text }));
    seen.push(heapStats().objectCount);
  }
  expect(log.map((e) => e.code)).toEqual(Array(4).fill("field"));
  expect(Math.max(...seen)).toBeLessThan(1_500_000);
});

const CONFIG = { listen: "192.0.2.1", port: 8787, kind: "api-key", builtAt: "2026-12-29T00:00:00Z", files: FILES };
test("a good gateway config is read, in either mode", () => {
  untouched = true;
  expect(parseConfig(CONFIG, RULES)).toEqual({ listen: "192.0.2.1", port: 8787, kind: "api-key", builtAt: Date.parse(CONFIG.builtAt), files: FILES });
  expect(parseConfig({ ...CONFIG, kind: "subscription" }, RULES).kind).toBe("subscription");
  for (const listen of ["10.0.0.0", "::1", "2001:db8::", "::ffff:192.0.2.1"]) expect(parseConfig({ ...CONFIG, listen }, RULES).listen).toBe(listen);
});
test.each([
  ["not an object", null],
  ["no address to listen on", { ...CONFIG, listen: undefined }],
  ["an empty address", { ...CONFIG, listen: "" }],
  ["an address that is not text", { ...CONFIG, listen: 1 }],
  ["a name in place of an address", { ...CONFIG, listen: "localhost" }],
  ["an address with a space", { ...CONFIG, listen: "192.0.2.1 " }],
  ...["0.0.0.0", "0", "::", "::0", "0:0:0:0:0:0:0:0", "::0.0.0.0", "::%1", "::ffff:0.0.0.0", "::FFFF:0:0", "0:0:0:0:0:ffff::"].map((listen): [string, unknown] => [`${listen}, which means every address`, { ...CONFIG, listen }]),
  ["no port", { ...CONFIG, port: undefined }],
  ["port 0, which means any port", { ...CONFIG, port: 0 }],
  ["a port over the range", { ...CONFIG, port: 65536 }],
  ["a port as text", { ...CONFIG, port: "8787" }],
  ["no kind", { ...CONFIG, kind: undefined }],
  ["an unknown kind", { ...CONFIG, kind: "other" }],
  ["no build time", { ...CONFIG, builtAt: undefined }],
  ["a build time that is no time", { ...CONFIG, builtAt: "soon" }],
  ["a build time that is not text", { ...CONFIG, builtAt: 1 }],
  ["no hash of its files", { ...CONFIG, files: undefined }],
  ["a hash of its files that is none", { ...CONFIG, files: "" }],
  ["a hash of its files that is one short", { ...CONFIG, files: "a".repeat(63) }], ["a hash of its files that is one long", { ...CONFIG, files: "a".repeat(65) }],
  ["a hash of its files in capitals", { ...CONFIG, files: "A".repeat(64) }], ["a hash of its files that is not hex", { ...CONFIG, files: "g".repeat(64) }],
])("a gateway config is refused: %s", (_, value) => {
  untouched = true;
  expect(() => parseConfig(value, RULES)).toThrow("config is not usable");
});
test("subscription mode is refused while the rules hold no beta value for it", () => {
  untouched = true;
  expect(() => parseConfig({ ...CONFIG, kind: "subscription" }, { ...RULES, oauthBeta: "" })).toThrow("oauthBeta");
});
