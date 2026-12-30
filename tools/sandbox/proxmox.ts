// Puts the worker's machine back to its snapshot, starts it and stops it, through the Proxmox API. Its token
// can move this one machine only (host/api-token.sh). No option is ever sent, because some of them would start another
// kind of machine or step over a lock.
import type { Code } from "./codes";
import { SandboxError, SandboxRefusal } from "./errors";
import { isRecord } from "./json";

const SNAPSHOT = "clean";
const CALL_LIMIT_MS = 15_000;

export interface ProxmoxOptions { url: string; node: string; vmid: number; tokenId: string; token: string; ca: string | null; pollMs?: number; taskTimeoutMs?: number }

export class Proxmox {
  readonly #options: Required<ProxmoxOptions>;
  constructor(options: ProxmoxOptions) {
    // Trimmed, because fetch would send the token without a line break at its end and #broke would then look for one with it.
    this.#options = { ...options, token: options.token.trim(), pollMs: options.pollMs ?? 1000, taskTimeoutMs: options.taskTimeoutMs ?? 300_000 };
  }

  async needUnlocked(): Promise<void> {
    if ((await this.#state()).lock !== undefined) throw new SandboxRefusal("worker-locked");
  }

  // Resolves only when the host says the rollback worked and the machine is off, unlocked and on the snapshot. A
  // rollback that fails once it has begun to change the machine leaves a lock, which the token cannot clear. That takes
  // "qm unlock" on the host. One that fails before that, such as without the snapshot, leaves none.
  async rollback(): Promise<void> {
    await this.needUnlocked();
    await this.#task(`/snapshot/${SNAPSHOT}/rollback`, "reset-failed");
    const { status, lock } = await this.#state();
    // The entry "current" of this list is the machine itself. The state above does not name the snapshot.
    const list = await this.#call("GET", `${this.#machine}/snapshot`);
    const parent = Array.isArray(list) ? list.find((entry) => isRecord(entry) && entry.name === "current")?.parent : undefined;
    if (status !== "stopped" || lock !== undefined || parent !== SNAPSHOT) throw this.#broke("reset-failed", `after the rollback ${JSON.stringify({ status, lock, parent })}`);
  }

  async start(): Promise<void> {
    await this.#task("/status/start", "worker-down");
    const { status, qmpstatus } = await this.#state();
    // A paused machine still reads "running" in status.
    if (status !== "running" || qmpstatus !== "running") throw this.#broke("worker-down", `after the start ${JSON.stringify({ status, qmpstatus })}`);
  }

  async stop(): Promise<void> {
    await this.#task("/status/stop", "proxmox");
    const { status } = await this.#state();
    if (status !== "stopped") throw this.#broke("proxmox", `after the stop ${JSON.stringify({ status })}`);
  }

  get #machine(): string { return `/qemu/${this.#options.vmid}`; }

  async #state(): Promise<Record<string, unknown>> {
    const state = await this.#call("GET", `${this.#machine}/status/current`);
    if (!isRecord(state) || typeof state.status !== "string") throw this.#broke("proxmox", "the machine's state cannot be read");
    return state;
  }

  // Starts one task and waits for its end. The API answers at once with the task's id, whatever becomes of the task.
  async #task(path: string, failure: Code): Promise<void> {
    const id = await this.#call("POST", this.#machine + path);
    if (typeof id !== "string" || !/^UPID:[!-~]+$/.test(id)) throw this.#broke("proxmox", `${path} gave no task id`);
    const { pollMs, taskTimeoutMs } = this.#options;
    for (const end = performance.now() + taskTimeoutMs; ; await Bun.sleep(pollMs)) {
      const task = await this.#call("GET", `/tasks/${encodeURIComponent(id)}/status`);
      if (isRecord(task) && task.status === "stopped") {
        if (task.exitstatus === "OK") return;
        throw this.#broke(failure, `${path} ended with ${JSON.stringify(task.exitstatus)}`);
      }
      if (performance.now() >= end) throw this.#broke(failure, `${path} had not ended after ${taskTimeoutMs} ms`);
    }
  }

  async #call(method: "GET" | "POST", path: string): Promise<unknown> {
    const { url, node, tokenId, token, ca } = this.#options;
    let answer: unknown, status: string;
    try {
      const response = await fetch(`${url}/api2/json/nodes/${node}${path}`, {
        method, headers: { authorization: `PVEAPIToken=${tokenId}=${token}` }, redirect: "manual", signal: AbortSignal.timeout(CALL_LIMIT_MS),
        // Said outright, because NODE_TLS_REJECT_UNAUTHORIZED=0 would otherwise send the token to any host.
        tls: { rejectUnauthorized: true, ...(ca === null ? {} : { ca }) },
      });
      status = `${response.status} ${response.statusText}`;
      if (response.status === 200) answer = await response.json();
    } catch (error) {
      // Never its message. For a value that cannot be a header, Bun puts the whole value in there.
      const { code, name } = error as { code?: unknown; name?: unknown };
      status = String(typeof code === "string" ? code : name);
    }
    if (!isRecord(answer) || !Object.hasOwn(answer, "data")) throw this.#broke("proxmox", `${method} ${path} got ${status}`);
    return answer.data;
  }

  // The detail may hold text from the host, and the host was sent the token.
  #broke(code: Code, detail: string): SandboxError {
    return new SandboxError(code, detail.replaceAll(this.#options.token, "<token>"));
  }
}
