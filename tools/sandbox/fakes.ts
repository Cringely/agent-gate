// Local stand-ins for outside services. close() throws when nothing called the fake, so a test that awaits it
// cannot pass without having reached the fake.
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
