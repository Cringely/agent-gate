import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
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

test("the runner's git reads no settings of the machine or the user", () => {
  const dir = mkdtempSync(join(tmpdir(), "sandbox-own-")), file = join(dir, "settings");
  // Only here is the machine's file one that a test may write.
  const read = (env: Record<string, string>) => Bun.spawnSync(["git", "config", "--get", "example.word"], { cwd: dir, env: { ...childEnv(process.env), GIT_CONFIG_SYSTEM: file, HOME: dir, USERPROFILE: dir, ...env }, stdout: "pipe" }).stdout.toString().trim();
  try {
    writeFileSync(file, "[example]\nword = machine\n");
    expect(read({})).toBe("machine"); expect(read(OWN_GIT)).toBe("");
    writeFileSync(join(dir, ".gitconfig"), "[example]\nword = user\n");
    expect(read({})).toBe("user"); expect(read(OWN_GIT)).toBe("");
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
// A test may not write the machine's file of attributes, so git is asked whether it would read one.
test("the runner's git reads no attributes of the machine", () => {
  const read = (env: Record<string, string>) => Bun.spawnSync(["git", "var", "GIT_ATTR_SYSTEM"], { env: childEnv(process.env, env), stdout: "pipe", stderr: "pipe" }).stdout.toString().trim();
  expect(read({})).not.toBe(""); expect(read(OWN_GIT)).toBe("");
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
