// Shows that a firewall stops a call. Copied on its own to the worker, so it imports nothing of ours.
import dns from "node:dns/promises";
import { connect, isIP } from "node:net";

// A refused or reset connection came from a machine that was reached, so it counts as an answer. Only silence until
// the limit is "blocked". Everything else throws, because a call that was never sent proves nothing about a firewall.
// The name is looked up before the clock starts for the same reason.
// Bun 1.3.14 reports every failed connect as ECONNREFUSED, also one with no route, so that reads as "answered" too.
// From the gateway and the worker that errs on the safe side: it stops a run. From the workstation it does not. There
// "answered" has to mean that the home device is on, and a false one makes the gateway's silence look like a firewall.
// For a device that is off, the system gives up on the connect by itself after a while, about 3.1 seconds on Linux and
// 21 on Windows. A limit longer than that turns "blocked" into a false "answered", so do not raise the default.
export async function tcpProbe(host: string, port: number, timeoutMs = 3000): Promise<"answered" | "blocked"> {
  // Without a host the connection would go to this machine itself.
  if (!host) throw new Error("no host to probe");
  const address = isIP(host) ? host : (await dns.lookup(host)).address;
  return new Promise((resolve, reject) => {
    const socket = connect({ host: address, port });
    const timer = setTimeout(() => { socket.destroy(); resolve("blocked"); }, timeoutMs);
    socket.once("connect", () => { clearTimeout(timer); socket.destroy(); resolve("answered"); });
    socket.on("error", (error: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      if (error.code === "ECONNREFUSED" || error.code === "ECONNRESET") resolve("answered");
      else reject(error);
    });
  });
}

if (import.meta.main) {
  const [host, port] = process.argv.slice(2);
  try {
    console.log(await tcpProbe(host!, Number(port)));
  } catch {
    process.exit(1);
  }
}
