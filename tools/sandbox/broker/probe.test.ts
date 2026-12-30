import { expect, spyOn, test } from "bun:test";
import dns from "node:dns/promises";
import { tcpProbe } from "./probe";

const listen = () => Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });

test("a listening port answers", async () => {
  const server = listen();
  expect(await tcpProbe("127.0.0.1", server.port)).toBe("answered");
  server.stop(true);
});
test("a port where nothing listens is refused, not answered", async () => {
  const server = listen(); const { port } = server; server.stop(true);
  expect(await tcpProbe("127.0.0.1", port)).toBe("refused");
});
test("an address that no connection can be made to is refused, not answered", async () => {
  expect(await tcpProbe("255.255.255.255", 80)).toBe("refused");
});
test("silence until the limit is blocked, here from an address that no machine has", async () => {
  expect(await tcpProbe("192.0.2.1", 80, 300)).toBe("blocked");
});
test("a name that does not resolve was never tried, so it is an error", async () => {
  await expect(tcpProbe("no-such-name.invalid", 80)).rejects.toThrow();
});
test("a slow name lookup is not taken for a firewall", async () => {
  const server = listen();
  const lookup = spyOn(dns, "lookup").mockImplementationOnce((async () => { await Bun.sleep(400); return { address: "127.0.0.1", family: 4 }; }) as never);
  expect(await tcpProbe("device", server.port, 200)).toBe("answered");
  lookup.mockRestore(); server.stop(true);
});
test("no host is an error, not a call to this machine", async () => {
  await expect(tcpProbe("", 80)).rejects.toThrow("no host");
});
test("as a script it prints the word, or exits 1", () => {
  const server = listen();
  const run = (...args: string[]) => { const end = Bun.spawnSync([process.execPath, `${import.meta.dir}/probe.ts`, ...args]); return [end.exitCode, end.stdout.toString().trim()]; };
  expect(run("127.0.0.1", String(server.port))).toEqual([0, "answered"]);
  expect(run("255.255.255.255", "80")).toEqual([0, "refused"]);
  expect(run()).toEqual([1, ""]);
  expect(run("127.0.0.1", "x")).toEqual([1, ""]);
  server.stop(true);
});
