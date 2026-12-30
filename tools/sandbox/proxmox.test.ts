import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SandboxError, SandboxRefusal } from "./errors";
import { FakeProxmox, selfSigned, withTls } from "./fakes";
import { childEnv } from "./guard";
import { runBounded } from "./proc";
import { Proxmox, type ProxmoxOptions } from "./proxmox";

const LF = String.fromCharCode(10), CR = String.fromCharCode(13);
const VM = "/api2/json/nodes/node1/qemu/123456789";
let host: FakeProxmox, expected: "called" | "untouched";
beforeEach(() => { host = new FakeProxmox(); expected = "called"; });
afterEach(() => host.close(expected));
const client = (change: Partial<ProxmoxOptions> = {}) => new Proxmox({ ...host.options, ...change });
const posts = () => host.seen.filter((s) => s.call.startsWith("POST")).map((s) => s.call);

// The error a call ends with. A call that works fails the test.
async function errorOf(call: Promise<void>): Promise<any> {
  return call.then(() => { throw new Error("it worked"); }, (error) => error);
}
async function expectBroke(call: Promise<void>, code: string): Promise<SandboxError> {
  const error = await errorOf(call);
  expect(error).toBeInstanceOf(SandboxError);
  expect(error.code).toBe(code); expect(error.message).toBe(code);
  return error;
}

describe("rollback", () => {
  test("a rollback that worked resolves after one POST with an empty body", async () => {
    await client().rollback();
    expect(posts()).toEqual([`POST ${VM}/snapshot/clean/rollback`]);
    expect(host.seen.every((s) => s.body === "")).toBe(true);
    expect(host.vmStatus).toBe("stopped");
  });
  test("warnings are not a success", async () => {
    host.exit = "WARNINGS: 1";
    expect((await expectBroke(client().rollback(), "reset-failed")).detail).toContain("WARNINGS: 1");
  });
  test("the text of a failed task is in the detail only", async () => {
    host.exit = "volume 'x' does not exist";
    const error = await expectBroke(client().rollback(), "reset-failed");
    expect(error.detail).toContain(host.exit); expect(String(error)).not.toContain(host.exit);
  });
  test("a task without an exit status is not a success", async () => {
    host.vmStatus = "stopped";   // so that only the missing status is wrong
    host.respond = (req) => (req.url.includes("/tasks/") ? Response.json({ data: { status: "stopped" } }) : null);
    await expectBroke(client().rollback(), "reset-failed");
  });
  test("a task that never ends is given up", async () => {
    host.neverEnds = true;
    await expectBroke(client({ taskTimeoutMs: 50 }).rollback(), "reset-failed");
  });
  test.each<[string, (h: FakeProxmox) => void]>([
    ["still runs", (h) => { h.vmStatus = "running"; }],
    ["stands on another snapshot", (h) => { h.vmStatus = "stopped"; h.parent = "other"; }],
  ])("a task that says OK over a machine that %s is not believed", async (_name, set) => {
    host.changesNothing = true; set(host);
    await expectBroke(client().rollback(), "reset-failed");
  });
  test("a lock that is there after the task is not believed either", async () => {
    host.respond = (req) => { if (req.url.includes("/tasks/")) host.lock = "backup"; return null; };
    await expectBroke(client().rollback(), "reset-failed");
  });
  test("a locked machine refuses before anything is sent to it", async () => {
    host.lock = "rollback";
    const error = await errorOf(client().rollback());
    expect(error).toBeInstanceOf(SandboxRefusal); expect(error.code).toBe("worker-locked");
    expect(posts()).toEqual([]);
  });
  test("the look at the lock alone changes nothing, and passes on an unlocked machine", async () => {
    await client().needUnlocked();
    host.lock = "backup";
    expect((await errorOf(client().needUnlocked())).code).toBe("worker-locked");
    expect(posts()).toEqual([]);
  });
  test("a second rollback after a failed one meets the lock it left", async () => {
    host.exit = "failed";
    await expectBroke(client().rollback(), "reset-failed");
    expect((await errorOf(client().rollback())).code).toBe("worker-locked");
  });
});

describe("start and stop", () => {
  test("start waits for the task and for a machine that runs", async () => {
    host.vmStatus = "stopped";
    await client().start();
    expect(posts()).toEqual([`POST ${VM}/status/start`]); expect(host.vmStatus).toBe("running");
  });
  test("a machine that runs but is paused is down", async () => {
    host.qmpstatus = "paused";
    await expectBroke(client().start(), "worker-down");
  });
  test("a start that failed, or that left the machine off, is down", async () => {
    host.vmStatus = "stopped"; host.exit = "no memory";
    expect((await expectBroke(client().start(), "worker-down")).detail).toContain("no memory");
    host.exit = "OK"; host.changesNothing = true;
    await expectBroke(client().start(), "worker-down");
    host.qmpstatus = "running";
    await expectBroke(client().start(), "worker-down");
  });
  test("stop waits for the task and for a machine that is off", async () => {
    await client().stop();
    expect(posts()).toEqual([`POST ${VM}/status/stop`]); expect(host.vmStatus).toBe("stopped");
  });
  test("a stop that failed, or that left the machine on, is an error", async () => {
    host.exit = "VM is locked";
    expect((await expectBroke(client().stop(), "proxmox")).detail).toContain("VM is locked");
    host.exit = "OK"; host.changesNothing = true;
    await expectBroke(client().stop(), "proxmox");
  });
});

describe("a host that does not answer as it should", () => {
  const text = (body: string) => () => new Response(body);
  test.each<[string, () => Response]>([
    ["403", () => new Response(null, { status: 403 })], ["500 with a good body", () => Response.json({ data: { status: "stopped" } }, { status: 500 })],
    ["another success status", () => Response.json({ data: { status: "stopped" } }, { status: 202 })],
    ["text", text("hello")], ["nothing", text("")], ["null", text("null")], ["no data", text("{}")], ["a state without a status", text('{"data":{}}')],
  ])("%s is an error before any POST", async (_name, answer) => {
    host.respond = answer;
    await expectBroke(client().rollback(), "proxmox");
    expect(posts()).toEqual([]);
  });
  test.each(["no id", "", "UPID:a b", 7, null])("a POST answered with %p is an error", async (data) => {
    host.respond = (req) => (req.method === "POST" ? Response.json({ data }) : null);
    await expectBroke(client().rollback(), "proxmox");
    expect(host.seen.some((s) => s.call.includes("/tasks/"))).toBe(false);
  });
  test("a refused connection is an error", async () => {
    const gone = new FakeProxmox(), options = gone.options;
    await gone.close("untouched");
    await expectBroke(new Proxmox(options).rollback(), "proxmox");
    expected = "untouched";
  });
  test("a redirect is not followed", async () => {
    const elsewhere = new FakeProxmox();
    host.respond = (req) => Response.redirect(elsewhere.url + new URL(req.url).pathname, 307);
    await expectBroke(client().rollback(), "proxmox");
    await elsewhere.close("untouched");
  });
  test.each<[string, () => Response | Promise<Response>]>([
    ["never answers", () => new Promise<Response>(() => {})],
    ["stops in the middle", () => new Response(new ReadableStream({ start: (c) => c.enqueue(new TextEncoder().encode('{"data":')) }))],
  ])("a host that %s is given 15 seconds", async (_name, answer) => {
    host.respond = answer;
    const real = AbortSignal.timeout.bind(AbortSignal);
    const spy = spyOn(AbortSignal, "timeout").mockImplementation((ms) => real(ms / 150));
    try {
      expect((await expectBroke(client().rollback(), "proxmox")).detail).toContain("TimeoutError");
      expect(spy.mock.calls).toEqual([[15_000]]);
    } finally { spy.mockRestore(); }
  });
});

describe("the token", () => {
  test("is in the header of every request", async () => {
    await client().rollback(); await client().start(); await client().stop();
    const { tokenId, token } = host.options;
    expect(host.seen.length).toBeGreaterThan(10);
    expect(new Set(host.seen.map((s) => s.authorization))).toEqual(new Set([`PVEAPIToken=${tokenId}=${token}`]));
    expect(host.seen.filter((s) => s.call.includes(token))).toEqual([]);
  });
  // A host that sends back what it got, in each place the client reads.
  test.each<[string, (h: FakeProxmox, token: string) => void]>([
    ["the status line", (h, token) => { h.respond = () => new Response(token, { status: 403, statusText: `no ${token}` }); }],
    ["the exit text", (h, token) => { h.exit = `failed for ${token}`; }],
    ["the state", (h, token) => { h.changesNothing = true; h.vmStatus = token; }],
    ["the snapshot", (h, token) => { h.changesNothing = true; h.vmStatus = "stopped"; h.parent = token; }],
    ["a redirect", (h, token) => { h.respond = () => Response.redirect(`https://192.0.2.1/${token}`, 302); }],
    ["the task id", (h, token) => { h.respond = (req) => (req.method === "POST" ? Response.json({ data: `UPID:${token}` }) : null); }],
  ])("does not come back in an error through %s", async (_name, set) => {
    const { token } = host.options;
    set(host, token);
    const error = await errorOf(client().rollback());
    expect(error).toBeInstanceOf(SandboxError); expect(error.detail).not.toBe("");
    expect(`${error.message} ${error.detail} ${Bun.inspect(error)}`).not.toContain(token);
  });
  // A command's output ends in a line break, and fetch leaves that out of the header by itself. Untrimmed, the token
  // would work and then not be found in what the host sends back.
  test.each<[string, string]>([["a line feed", LF], ["a carriage return and a line feed", CR + LF], ["a space", " "]])(
    "with %s at its end works and is still taken out of an error", async (_name, end) => {
      const { token } = host.options, padded = client({ token: token + end });
      await padded.rollback();
      host.exit = `failed for ${token}`;
      const { detail } = await expectBroke(padded.rollback(), "reset-failed");
      expect(detail).toContain("failed for <token>"); expect(detail).not.toContain(token);
    });
  test("is not in the error for a value that cannot be a header, nor in a printed client", async () => {
    const token = ["left", "right"].join(String.fromCharCode(10));
    const error = await expectBroke(client({ token }).rollback(), "proxmox");
    expect(Bun.inspect(error) + error.detail).not.toMatch(/left|right/);
    expect(Bun.inspect(client(), { depth: 9 })).not.toContain(host.options.token);
    expected = "untouched";
  });
});

describe("over TLS", () => {
  const own = selfSigned(), other = selfSigned();
  const behindTls = (work: (url: string) => Promise<void>) => withTls(host, own, work);
  test("the host is accepted when its certificate is the given one", () => behindTls(async (url) => {
    await client({ url, ca: own.cert }).rollback();
  }));
  test("any other host gets nothing", () => behindTls(async (url) => {
    for (const ca of [other.cert, null]) expect((await expectBroke(client({ url, ca }).rollback(), "proxmox")).detail).toContain("SELF_SIGNED");
    expected = "untouched";
  }));
  test("nor does the right certificate at an address it does not name", () => behindTls(async (url) => {
    const error = await expectBroke(client({ url: url.replace("127.0.0.1", "localhost"), ca: own.cert }).rollback(), "proxmox");
    expect(error.detail).toContain("ALTNAME");
    expected = "untouched";
  }));
  // In a process of its own, because Bun reads the variable once.
  test("nor does it when the environment turns the check off", () => behindTls(async (url) => {
    const code = `const { Proxmox } = await import(process.argv[1]);
      await new Proxmox(JSON.parse(process.argv[2])).rollback().then(() => console.log("it worked"), (error) => console.log(error.code, error.detail));`;
    const end = await runBounded([process.execPath, "-e", code, join(import.meta.dir, "proxmox.ts"), JSON.stringify({ ...host.options, url, ca: other.cert })],
      { cwd: tmpdir(), env: childEnv(process.env, { NODE_TLS_REJECT_UNAUTHORIZED: "0" }), timeoutMs: 20_000, maxBytes: 100_000 });
    expect(new TextDecoder().decode(end.stdout)).toMatch(/^proxmox .*SELF_SIGNED/);
    expected = "untouched";
  }), 30_000);
});
