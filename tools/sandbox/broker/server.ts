import { isIP } from "node:net";
import { isRecord } from "../json";
import { LeaseError, cost as priced, parseOpen, type Lease } from "./lease";
import type { RequestLine, RunLines } from "./log";
import { checkRequest, type Price, type Rules } from "./rules";

export type CredentialKind = "api-key" | "subscription";
export interface BrokerOptions { rules: Rules; lease: Lease; upstream: string; kind: CredentialKind; secret: string; log: (line: RequestLine) => void; readMs?: number }
export interface ProbeTarget { host: string; port: number }
export interface GatewayFacts { kind: CredentialKind; ageDays: () => number; files: string; probe: () => ProbeTarget; log: () => RunLines }
export interface GatewayConfig { listen: string; port: number; kind: CredentialKind; builtAt: number; files: string }

const RESPONSE_HEADERS = ["content-type", "retry-after", "x-should-retry", "request-id"];
// The provider's own number for a request, which it asks for when somebody reports one.
const REQUEST_ID = /^[A-Za-z0-9_-]{1,100}$/;
// Bodies being read at once. Eight of the largest size are 32 MiB, and the broker may use 700 MB.
const MAX_READING = 8;
// The longest one body may take to arrive. A worker that is cut off in the middle of an upload sends no end, so without
// a limit its eight places would stay taken for every later run. Ending the reads with the lease was rejected: a worker
// could then still block its own run for good with eight uploads that never finish.
const READ_MS = 60_000;

// Bun's own error page shows the error to the client, and it is on unless development is false.
export const SERVER = { idleTimeout: 0, development: false, error: () => new Response(null, { status: 500 }) } as const;

// The address that means every card, in all its spellings, the IPv6 form of the IPv4 one included. For text that isIP took.
const EVERY_CARD = /^[0:.]+(ffff:[0:.]+)?(%.*)?$/i;

// Reads what gateway-setup.sh wrote, already parsed. Without an address, or with the one above, Bun would listen on every
// card, the home network's included. A name could turn into any address. Without a port Bun would pick one.
export function parseConfig(value: unknown, rules: Rules): GatewayConfig {
  const { listen, port, kind, builtAt, files } = isRecord(value) ? value : {};
  const built = typeof builtAt === "string" ? Date.parse(builtAt) : NaN;
  if (typeof listen !== "string" || isIP(listen) === 0 || EVERY_CARD.test(listen) || !Number.isInteger(port) || (port as number) < 1 || (port as number) > 65535 ||
    (kind !== "api-key" && kind !== "subscription") || Number.isNaN(built) || typeof files !== "string" || !/^[0-9a-f]{64}$/.test(files)) throw new Error("the gateway's config is not usable");
  if (kind === "subscription" && rules.oauthBeta === "") throw new Error("subscription mode needs oauthBeta in rules.json");
  return { listen, port: port as number, kind, builtAt: built, files };
}

function refuse(status: number, code: string): Response {
  const body = { type: "error", error: { type: "permission_error", message: `sandbox broker: ${code}` } };
  const headers: Record<string, string> = code === "busy" ? { "retry-after": "2" } : { "x-should-retry": "false" };
  return Response.json(body, { status, headers });
}

// Reads the usage numbers out of an answer as it passes by. The provider's numbers are running totals, so
// the last one counts. complete is false until the final numbers have been seen.
class UsageMeter {
  #text = "";
  readonly #decoder = new TextDecoder();
  readonly #usage: Record<string, number> = {};
  complete = false;
  serverTool = false;
  constructor(private readonly streaming: boolean) {}
  push(chunk: Uint8Array): void {
    this.#text += this.#decoder.decode(chunk, { stream: true });
    if (!this.streaming) return;
    const lines = this.#text.split("\n");
    this.#text = lines.pop()!;
    for (const line of lines) if (line.startsWith("data:") && line.includes('"usage"')) this.#take(line.slice(5));
  }
  end(): void {
    if (!this.streaming) this.#take(this.#text);
  }
  microUsd(p: Price): number {
    const n = (name: string) => this.#usage[name] ?? 0;
    return n("input_tokens") * p.input + n("cache_creation_input_tokens") * p.cacheWrite + n("cache_read_input_tokens") * p.cacheRead + n("output_tokens") * p.output;
  }
  #take(json: string): void {
    let event: any;
    try { event = JSON.parse(json); } catch { return; }
    const usage = event?.usage ?? event?.message?.usage;
    if (typeof usage !== "object" || usage === null) return;
    for (const [name, value] of Object.entries(usage)) if (typeof value === "number") this.#usage[name] = value;
    if (Object.values(usage.server_tool_use ?? {}).some((n) => typeof n === "number" && n > 0)) this.serverTool = true;
    if (!this.streaming || event.type === "message_delta") this.complete = true;
  }
}

// Passes the stream on unchanged. onEnd(false) means that the client went away or the stream broke.
function tap(body: ReadableStream<Uint8Array>, onChunk: (c: Uint8Array) => void, onEnd: (whole: boolean) => void): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  return new ReadableStream({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) { onEnd(true); controller.close(); } else { onChunk(value); controller.enqueue(value); }
      } catch (error) { onEnd(false); controller.error(error); }
    },
    async cancel(reason) { onEnd(false); await reader.cancel(reason); },
  });
}

// The one thing that brokerFetch needs from Bun's server, which Bun hands to fetch as its second argument.
type Timeouts = { timeout(req: Request, seconds: number): void };

export function brokerFetch(o: BrokerOptions): (req: Request, server?: Timeouts) => Promise<Response> {
  // A space or line break inside it would make every request throw later, and that error can quote the value.
  if (!/^[!-~]+$/.test(o.secret)) throw new Error("the credential is not one printable word");
  let reading = 0;
  return async (req, server) => {
    const url = new URL(req.url);
    const known = o.rules.endpoints.some((e) => e.path === url.pathname);
    // A request that was turned away belongs to the run whose lease is open or was the last one.
    const log = (line: Pick<RequestLine, "status" | "code" | "bytes"> & Partial<RequestLine>) =>
      o.log({ at: new Date().toISOString(), run: o.lease.status().run, path: known ? url.pathname : "other", model: null, microUsd: 0, sent: false, requestId: null, ...line });
    const deny = (status: number, code: string, bytes: number, model: string | null = null) => { log({ status, code, bytes, model }); return refuse(status, code); };

    // Both before the body is read, so a hostile worker cannot fill the gateway's memory.
    if (o.lease.turnedAway()) return deny(o.rules.refusalStatus, "lease-closed", 0);
    if (reading >= MAX_READING) return deny(429, "busy", 0);
    let body: Uint8Array;
    const late = Promise.withResolvers<null>();
    const timer = setTimeout(() => late.resolve(null), o.readMs ?? READ_MS);
    reading++;
    try {
      const read = await Promise.race([req.arrayBuffer(), late.promise]);
      // Not counted by the lease, because the upload may have begun under an earlier one.
      if (read === null) {
        // The answer frees the body, but SERVER has no idle limit, so the connection would stay open until its client
        // ends it. Bun 1.3.14 ends it a few seconds after this, also while bytes still trickle in, and no other
        // connection is touched. A "connection: close" header was rejected, because Bun sends it and does not close.
        server?.timeout(req, 1);
        return deny(o.rules.refusalStatus, "slow-body", 0);
      }
      body = new Uint8Array(read);
    } finally { clearTimeout(timer); reading--; }

    // Collects what the check of the body before this one left behind, which can be some 250 MB for a hostile body of
    // 4 MiB. Bun does not do it in time on its own: without this line eight of them came within 4 MiB of the broker's
    // memory limit. After the check would be too early, because the stack still points at what was parsed.
    Bun.gc(true);
    const checked = checkRequest({ method: req.method, path: url.pathname, query: url.search, headers: req.headers, body }, o.rules);
    if (!checked.ok) { o.lease.refused(); return deny(o.rules.refusalStatus, checked.code, body.length); }
    const price = o.rules.models[checked.model]!;
    // Three bytes a token is meant to err high for text, but nobody has confirmed that it does. For a picture or a
    // document it would not, because a small file can cost many times its size, so rules.json lists neither.
    const worst = checked.kind === "count" ? 0 : Math.ceil((body.length / 3) * price.cacheWrite + checked.maxTokens * price.output);
    const ticket = o.lease.admit(checked.kind, worst);
    if (ticket === "busy") return deny(429, "busy", body.length, checked.model);
    if (ticket === "lease-closed") return deny(o.rules.refusalStatus, "lease-closed", body.length, checked.model);

    const { headers } = checked;
    headers.set("accept-encoding", "identity");
    headers.set("content-type", "application/json");
    if (o.kind === "api-key") headers.set("x-api-key", o.secret);
    else {
      headers.set("authorization", `Bearer ${o.secret}`);
      const betas = headers.get("anthropic-beta") ?? "";
      if (o.rules.oauthBeta !== "" && !betas.includes(o.rules.oauthBeta)) headers.set("anthropic-beta", [betas, o.rules.oauthBeta].filter((b) => b !== "").join(","));
    }

    let res: Response | null = null;
    let meter: UsageMeter | null = null;
    let settled = false;
    const settle = (status: number, code: string, cost: number, ok: boolean) => {
      if (settled) return;
      settled = true;
      for (const signal of ends) signal.removeEventListener("abort", stop);
      o.lease.settle(ticket, cost, ok, meter?.serverTool);
      const requestId = res?.headers.get("request-id") ?? "";
      log({ run: ticket.run, model: checked.model, status, code, bytes: body.length, microUsd: Math.round(priced(cost)), sent: true, requestId: REQUEST_ID.test(requestId) ? requestId : null });
    };
    const finish = (whole: boolean) => {
      if (res !== null && !res.ok) return settle(res.status, "upstream", 0, false);
      meter?.end();
      const complete = whole && (checked.kind === "count" || meter?.complete === true);
      const seen = checked.kind === "count" ? 0 : (meter?.microUsd(price) ?? 0);
      settle(res?.status ?? 502, complete ? "ok" : "cut", complete ? seen : Math.max(worst, seen), complete);
    };
    // Settled here and not when the stream notices. The answer to the runner's close then holds this cost, and a client
    // that leaves before the first byte does not keep its place: Bun never reads or cancels an answer nobody waits for.
    // The listeners come off again, because one left on the lease's signal keeps the request's body for the whole run.
    // AbortSignal.any was rejected for that reason: it kept every body.
    const cut = new AbortController();
    const ends = [ticket.signal, req.signal];
    const stop = () => { finish(false); cut.abort(); };
    for (const signal of ends) signal.addEventListener("abort", stop);
    if (req.signal.aborted) stop();

    try {
      // Bun gives up on a provider that is silent for 300 seconds, unless timeout is false (https://bun.sh/blog/bun-v1.0.4).
      // Its type files leave the option out, hence the cast. The lease's deadline still ends a request.
      const options = { method: "POST", headers, body, signal: cut.signal, redirect: "manual", timeout: false } as RequestInit;
      res = await fetch(`${o.upstream}${url.pathname}${url.search}`, options);
    } catch {
      settle(502, "upstream", worst, false);
      return refuse(502, "upstream");
    }
    if (res.status >= 300 && res.status < 400) { settle(502, "redirect", 0, false); return refuse(502, "redirect"); }

    const usage = new UsageMeter((res.headers.get("content-type") ?? "").startsWith("text/event-stream"));
    meter = usage;
    const out = new Headers();
    for (const [name, value] of res.headers) if (RESPONSE_HEADERS.includes(name) || name.startsWith("anthropic-ratelimit-")) out.set(name, value);
    if (res.body === null) { finish(true); return new Response(null, { status: res.status, headers: out }); }
    return new Response(tap(res.body, (c) => usage.push(c), finish), { status: res.status, headers: out });
  };
}

export function controlFetch(lease: Lease, facts: GatewayFacts): (req: Request) => Promise<Response> {
  return async (req) => {
    const route = `${req.method} ${new URL(req.url).pathname}`;
    try {
      if (route === "GET /status") return Response.json({ ...lease.status(), gatewayAgeDays: facts.ageDays(), kind: facts.kind, files: facts.files, probe: facts.probe() });
      if (route === "GET /log") return Response.json(facts.log());
      if (route === "POST /open") return Response.json(lease.open(parseOpen(await req.json())));
      if (route === "POST /close") return Response.json(lease.close());
    } catch (error) {
      return Response.json({ error: error instanceof LeaseError ? error.code : "bad-request" }, { status: 409 });
    }
    return Response.json({ error: "unknown" }, { status: 404 });
  };
}
