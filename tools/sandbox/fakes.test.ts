import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CLOSED_GIT, FakeProvider } from "./fakes";
import { childEnv } from "./guard";
import { OWN_GIT, openRepo, ownSettings } from "./runner";

test("a fake nobody called fails", async () => {
  await expect(new FakeProvider().close()).rejects.toThrow("never called");
});
test("a fake that should stay untouched fails when called", async () => {
  const fake = new FakeProvider();
  await fetch(`${fake.url}/v1/messages`, { method: "POST", body: '{"model":"m"}' });
  await expect(fake.close("untouched")).rejects.toThrow("was called");
});

// What keeps the tests off the real GitHub when a refusal is missing. The runner's own git runs here, with the settings it always has.
test.each([["ssh", "git@github.com:Cringely/agent-harness-core.git", "a test may not reach a real host"], ["https", "https://github.com/Cringely/agent-harness-core.git", "127.0.0.1"]])("a test's clone reaches no github.com over %s", async (_name, address, words) => {
  const dir = mkdtempSync(join(tmpdir(), "sandbox-closed-")), at = join(dir, "repo.git"), env = childEnv(process.env, OWN_GIT);
  const git = (...args: string[]) => Bun.spawnSync(["git", "--git-dir", at, ...args], { cwd: dir, env, stdout: "pipe", stderr: "pipe" });
  try {
    expect(git("init", "-q", "--bare").exitCode).toBe(0);
    for (const [name, value] of CLOSED_GIT) expect(git("config", name, value).exitCode).toBe(0);
    const end = git(...ownSettings(address), "ls-remote", address);
    expect(end.exitCode).toBe(128); expect(end.stderr.toString()).toContain(words); expect(end.stdout.toString()).toBe("");
    const error = await openRepo(dir, address).export(null).then(() => null, (e) => e);
    expect(error?.detail).toBe("git fetch: exit 128");
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}, 30_000);
