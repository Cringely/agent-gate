// Local stand-ins for outside services. close() throws when nothing called the fake, so a test that awaits it
// cannot pass without having reached the fake.
import { generateKeyPairSync, sign } from "node:crypto";
import type { ProxmoxOptions } from "./proxmox";

export abstract class Fake {
  readonly hits: string[] = [];
  readonly #server = Bun.serve({
    hostname: "127.0.0.1", port: 0, idleTimeout: 0,
    fetch: async (req) => {
      this.hits.push(`${req.method} ${new URL(req.url).pathname}`);
      return this.handle(req);
    },
  });
  get url(): string { return `http://127.0.0.1:${this.#server.port}`; }
  protected abstract handle(req: Request): Response | Promise<Response>;
  async close(expect: "called" | "untouched" = "called"): Promise<void> {
    await this.#server.stop(true);
    if (expect === "called" && this.hits.length === 0) throw new Error(`${this.constructor.name} was never called`);
    if (expect === "untouched" && this.hits.length > 0) throw new Error(`${this.constructor.name} was called`);
  }
}

const USAGE = { input_tokens: 100, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 1 };

// A streamed answer in the provider's event format: one block, then the final usage.
export function messageStream(model: string, block: object, usage: Record<string, unknown> = { output_tokens: 10 }): Response {
  const b = block as { type: string; text?: string; name?: string; input?: object };
  const tool = b.type === "tool_use";
  const events = [
    { type: "message_start", message: { id: "msg_fake", type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage: USAGE } },
    { type: "content_block_start", index: 0, content_block: tool ? { type: "tool_use", id: `toolu_${b.name}`, name: b.name, input: {} } : { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: tool ? { type: "input_json_delta", partial_json: JSON.stringify(b.input) } : { type: "text_delta", text: b.text } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: tool ? "tool_use" : "end_turn", stop_sequence: null }, usage },
    { type: "message_stop" },
  ];
  const text = events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("");
  return new Response(text, { headers: { "content-type": "text/event-stream" } });
}

export class FakeProvider extends Fake {
  seen: { headers: Headers; body: string }[] = [];
  respond: (body: any) => Response = (body) => messageStream(body.model, { type: "text", text: "done" });
  protected async handle(req: Request): Promise<Response> {
    const body = await req.text();
    this.seen.push({ headers: req.headers, body });
    return this.respond(body === "" ? {} : JSON.parse(body));
  }
}

// One worker machine on a Proxmox host, as far as the runner's token can see and move it. A test sets the public fields.
// A task runs until it has been asked about twice, and only its end changes the machine, so a client that does not wait
// reads the old state.
export class FakeProxmox extends Fake {
  exit = "OK";                          // how every task ends
  neverEnds = false;
  changesNothing = false;               // a task then ends as exit says and leaves the machine as it was
  vmStatus = "running";
  qmpstatus: string | null = null;      // null: the same as vmStatus
  lock: string | null = null;
  parent = "clean";
  respond: (req: Request) => Response | null | Promise<Response | null> = () => null;   // an answer in place of the usual one
  readonly seen: { call: string; authorization: string | null; body: string }[] = [];
  readonly #token = crypto.randomUUID();
  readonly #tasks = new Map<string, { path: string; asked: number }>();

  get options(): ProxmoxOptions {
    return { url: this.url, node: "node1", vmid: 123_456_789, tokenId: "runner@pve!sandbox", token: this.#token, ca: null, pollMs: 1, taskTimeoutMs: 5000 };
  }

  protected async handle(req: Request): Promise<Response> {
    const { pathname, search } = new URL(req.url), body = await req.text();
    this.seen.push({ call: `${req.method} ${pathname}${search}`, authorization: req.headers.get("authorization"), body });
    const other = await this.respond(req);
    if (other !== null) return other;
    if (req.headers.get("authorization") !== `PVEAPIToken=runner@pve!sandbox=${this.#token}`) return new Response(null, { status: 401 });
    // The real API refuses an option it does not know. No option is known here, because the runner may send none.
    if (search !== "" || body !== "") return new Response(null, { status: 400 });
    const data = this.#answer(req.method, decodeURIComponent(pathname));
    return data === null ? new Response(null, { status: 501 }) : Response.json({ data });
  }

  #answer(method: string, path: string): unknown {
    const node = "/api2/json/nodes/node1", vm = `${node}/qemu/123456789`;
    if (method === "POST" && [`${vm}/status/start`, `${vm}/status/stop`, `${vm}/snapshot/clean/rollback`].includes(path)) {
      const id = `UPID:node1:0000C3D4:00E5F6A7:${this.#tasks.size.toString(16).toUpperCase().padStart(8, "0")}:qmtask:123456789:runner@pve!sandbox:`;
      this.#tasks.set(id, { path: path.slice(vm.length), asked: 0 });
      return id;
    }
    if (method !== "GET") return null;
    if (path === `${vm}/status/current`) {
      return { vmid: 123_456_789, status: this.vmStatus, qmpstatus: this.qmpstatus ?? this.vmStatus, ...(this.lock === null ? {} : { lock: this.lock }) };
    }
    if (path === `${vm}/snapshot`) return [{ name: "clean", vmstate: 0 }, { name: "current", running: this.vmStatus === "running" ? 1 : 0, parent: this.parent }];
    const id = path.slice(`${node}/tasks/`.length, -"/status".length), task = this.#tasks.get(id);
    if (task === undefined || path !== `${node}/tasks/${id}/status`) return null;
    task.asked++;
    if (this.neverEnds || task.asked === 1) return { upid: id, status: "running" };
    if (task.asked === 2 && !this.changesNothing) this.#finish(task.path);
    return { upid: id, status: "stopped", exitstatus: this.exit };
  }

  #finish(path: string): void {
    const done = this.exit === "OK" || this.exit.startsWith("WARNINGS: ");
    if (path.endsWith("/rollback")) {
      // It switches the machine off first. One that fails leaves its lock.
      this.vmStatus = "stopped";
      if (done) this.parent = "clean"; else this.lock = "rollback";
    } else if (done) this.vmStatus = path === "/status/start" ? "running" : "stopped";
  }
}

// A certificate for 127.0.0.1 and github.com that signs itself. Built by hand, because neither Bun nor Windows brings a tool for it.
export function selfSigned(): { cert: string; key: string } {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const der = (tag: number, ...parts: Uint8Array[]) => {
    const body = Buffer.concat(parts), size = body.length < 128 ? [body.length] : [0x82, body.length >> 8, body.length & 255];
    return Buffer.concat([Buffer.from([tag, ...size]), body]);
  };
  const oid = (hex: string) => der(6, Buffer.from(hex, "hex"));
  const algorithm = der(0x30, oid("2a8648ce3d040302"));                                                  // ecdsa-with-SHA256
  const name = der(0x30, der(0x31, der(0x30, oid("550403"), der(12, Buffer.from(crypto.randomUUID())))));  // commonName
  const address = der(0x30, oid("551d11"), der(4, der(0x30, der(0x82, Buffer.from("github.com")), der(0x87, Buffer.from([127, 0, 0, 1])))));     // subjectAltName
  const body = der(0x30, der(0xa0, der(2, Buffer.from([2]))), der(2, Buffer.from([1])), algorithm, name,
    der(0x30, der(23, Buffer.from("200101000000Z")), der(23, Buffer.from("491231235959Z"))), name,
    publicKey.export({ type: "spki", format: "der" }), der(0xa3, der(0x30, address)));
  const cert = der(0x30, body, algorithm, der(3, Buffer.from([0]), sign("sha256", body, privateKey)));
  const lines = ["-----BEGIN CERTIFICATE-----", cert.toString("base64"), "-----END CERTIFICATE-----", ""];
  return { cert: lines.join(String.fromCharCode(10)), key: privateKey.export({ type: "pkcs8", format: "pem" }) as string };
}

// Settings for a test's clone, so that git reaches no real host when a refusal is missing: no SSH, and a proxy on a port that nobody
// listens on. A test that has a server of its own names another proxy after this.
// They stand in the clone's own file, because the code under test gives its children a fixed list of variables, and a
// GIT_SSH_COMMAND of the test would not be among them.
export const CLOSED_GIT = [["core.sshCommand", "echo 'a test may not reach a real host' >&2; false"], ["ssh.variant", "simple"], ["http.proxy", "http://127.0.0.1:1"]] as const;

// Puts a fake behind a certificate, until stop() or while work runs.
export function tlsFront(fake: Fake, tls: { cert: string; key: string }): { url: string; stop: () => Promise<void> } {
  const front = Bun.serve({ hostname: "127.0.0.1", port: 0, tls,
    fetch: (req) => fetch(fake.url + new URL(req.url).pathname, { method: req.method, headers: { authorization: req.headers.get("authorization") ?? "" } }) });
  return { url: `https://127.0.0.1:${front.port}`, stop: () => front.stop(true) };
}
export async function withTls(fake: Fake, tls: { cert: string; key: string }, work: (url: string) => Promise<void>): Promise<void> {
  const front = tlsFront(fake, tls);
  try { await work(front.url); } finally { await front.stop(); }
}
