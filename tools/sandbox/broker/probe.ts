// Tells whether a firewall may be stopping a call. Copied on its own to the worker, so it imports nothing of ours.
import dns from "node:dns/promises";
import { connect, isIP } from "node:net";

// answered: the connection was made, so a machine is on and listens there.
// refused:  the connect failed before the limit. Bun 1.3.14 reports every failed connect as ECONNREFUSED, also one with no
//           route, so this shows neither that a machine is there nor that a firewall held.
// blocked:  nothing came back until the limit. A firewall that drops the call looks like this, and so does a device that
//           is off. This word alone never shows a firewall.
// So a caller may take only "blocked" for a firewall that holds, and only after its own control, a call to the same address
// and port from a place that no firewall cuts off, was "answered". Two words were rejected: with a refusal counted as an
// answer, a control that has no route to the device passes for one that found it on.
// Everything else throws, because a call that was never sent proves nothing. The name is looked up before the clock
// starts for the same reason.
// The system gives up on a silent connect by itself after a while. Windows does so after about 21 seconds, and Linux
// after about 3.1 when the address is on the same link and no machine there has it. With a limit longer than that,
// silence reads as "refused" and no firewall ever passes, so do not raise the default.
export type ProbeWord = "answered" | "refused" | "blocked";
export async function tcpProbe(host: string, port: number, timeoutMs = 3000): Promise<ProbeWord> {
  // Without a host the connection would go to this machine itself.
  if (!host) throw new Error("no host to probe");
  const address = isIP(host) ? host : (await dns.lookup(host)).address;
  return new Promise((resolve, reject) => {
    const socket = connect({ host: address, port });
    const timer = setTimeout(() => { socket.destroy(); resolve("blocked"); }, timeoutMs);
    socket.once("connect", () => { clearTimeout(timer); socket.destroy(); resolve("answered"); });
    socket.on("error", (error: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      if (error.code === "ECONNREFUSED" || error.code === "ECONNRESET") resolve("refused");
      else reject(error);
    });
  });
}

// Whether host is an address that one device can have, so that the runner and the gateway mean the same one. A name could
// lead each of them to another device. An IPv6 address is not taken, because the gateway has IPv6 off and would only ever
// read "refused". image/worker-setup.sh has the same rule for PROBE_HOST. Whether an address ends a network and so calls
// all of it depends on the network's length, which nobody knows here. The control then gets no answer.
export function isDevice(host: unknown): host is string {
  if (typeof host !== "string" || isIP(host) !== 4) return false;
  const first = Number(host.split(".")[0]);
  return first !== 0 && first !== 127 && first < 224;   // no address, this machine itself, and groups up to everybody
}

if (import.meta.main) {
  const [host, port] = process.argv.slice(2);
  try {
    console.log(await tcpProbe(host!, Number(port)));
  } catch {
    process.exit(1);
  }
}
