// Runs whole jobs through sbx with real users, real units and the real paths. It needs Linux with systemd, root or
// sudo without a password, pwsh, git and jq. It adds two users and writes to /opt/sandbox, /srv, /work and
// /usr/local/bin/claude, so it runs only on a machine that may be thrown away: a GitHub runner, or one where
// SANDBOX_JOB_TEST=1 says so.
import { afterAll, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { filesHash } from "../files";

const enabled = process.platform === "linux" && (process.env.GITHUB_ACTIONS === "true" || process.env.SANDBOX_JOB_TEST === "1");
setDefaultTimeout(60_000);

const SBX = "/opt/sandbox/sbx";
const sudo = process.getuid?.() === 0 ? [] : ["sudo", "-n"];
function root(command: string[], stdin: string | Uint8Array = "") {
  const run = Bun.spawnSync([...sudo, ...command], { stdin: Buffer.from(stdin as string) });
  return { code: run.exitCode, out: run.stdout.toString(), err: run.stderr.toString() };
}
function must(command: string[], stdin: string | Uint8Array = "") {
  const run = root(command, stdin);
  if (run.code !== 0) throw new Error(`${command.join(" ")}: ${run.err}`);
  return run.out;
}

// The agent is a stand-in that runs the task's text as a script, so each test writes down what its agent does.
const CLAUDE = `#!/bin/bash
cat > "$HOME/prompt"
printf '%s\\n' "$@" > "$HOME/args"
sed '1,/^The task:$/d' "$HOME/prompt" > "$HOME/script"
. "$HOME/script"
`;
const TREE: Record<string, string> = {
  ".gitignore": "/.claude/\n",
  "src/value.txt": "one\n",
  "test/check.sh": "grep -q . src/value.txt && grep -qx 'the check' test/note.txt\n",
  "test/note.txt": "the check\n",
  "install/Install-Harness.ps1": "param($Target) New-Item -ItemType Directory \"$Target/.claude\" | Out-Null; Set-Content \"$Target/.claude/here\" yes; if (Test-Path \"$Target/src/no-install\") { exit 3 }\n",
};
const CHECK = { command: ["sh", "test/check.sh"], files: ["test/check.sh", "test/note.txt"] };
const LINES = [
  { type: "assistant", message: { content: [{ type: "text", text: "x" }, { type: "tool_use", name: "Edit" }] } },
  { type: "result", result: "I did it.", permission_denials: [{ tool_name: "WebFetch" }] },
].map((l) => `echo '${JSON.stringify(l)}'`).join("\n");

let dir = "";
function tar(files: Record<string, string>) {
  const tree = mkdtempSync(join(dir, "tree-"));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(tree, path)), { recursive: true });
    writeFileSync(join(tree, path), text);
  }
  const run = Bun.spawnSync(["tar", "-C", tree, "-cf", "-", "."]);
  if (run.exitCode !== 0) throw new Error("tar");
  return run.stdout;
}

interface Job { prompt: string; check?: { command: string[]; files: string[] }; tree?: Record<string, string>; feedback?: string; [limit: string]: unknown }
// What the runner does over SSH: three puts, a start, then a question every so often until the job is done.
async function job({ tree, feedback, ...task }: Job) {
  must([SBX, "put", "base.tar"], tar({ ...TREE, ...tree }));
  must([SBX, "put", "task.json"], JSON.stringify({ check: CHECK, model: "claude-opus-5-6", effort: "high", maxTurns: 300, checkSeconds: 20, agentSeconds: 20, ...task }));
  if (feedback !== undefined) must([SBX, "put", "feedback.txt"], feedback);
  expect(must([SBX, "done"])).toBe("no\n");
  must([SBX, "start"]);
  for (let i = 0; must([SBX, "done"]) !== "yes\n"; i++) {
    if (i > 200) throw new Error("the job did not end");
    await Bun.sleep(200);
  }
  return { status: JSON.parse(must([SBX, "get", "status.json"])), get: (name: string) => must([SBX, "get", name]) };
}
const DONE = { version: 1, stage: "done", agentExit: 0, streamFull: false, toolCalls: 0, toolDenied: 0, checkBefore: 0, check: 0 };

describe.skipIf(!enabled)("a job", () => {
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "job-test-"));
    must(["bash", "-c", '. "$1"; add_users', "bash", join(import.meta.dir, "worker-setup.sh")]);
    must(["install", "-d", "/opt/sandbox"]);
    for (const [name, mode] of [["sbx", "755"], ["claude.args", "644"], ["preamble.txt", "644"]] as const)
      must(["install", "-m", mode, join(import.meta.dir, name), "/opt/sandbox/"]);
    must(["bash", "-c", '. "$1"; record_files', "bash", join(import.meta.dir, "worker-setup.sh")]);
    must(["install", "-m", "755", "/dev/stdin", "/usr/local/bin/claude"], CLAUDE);
  });
  beforeEach(() => {
    root(["systemctl", "stop", "sandbox-job.service"]);
    must(["rm", "-rf", "/srv/run", "/srv/check", "/work"]);
  });
  afterAll(() => { if (dir !== "") rmSync(dir, { recursive: true, force: true }); });

  test("is told apart by the files its worker was built from", () => {
    expect(must([SBX, "files"])).toBe(`${filesHash("worker")}\n`);
  });

  test("comes back with the agent's change, and the check runs on the files it was given", async () => {
    const { status, get } = await job({
      prompt: `echo two > src/value.txt; echo gone > test/note.txt; echo new > src/new.txt\n${LINES}`,
      check: { ...CHECK, command: ["sh", "-c", "id -un; cat src/value.txt src/new.txt test/note.txt; sh test/check.sh"] },
      tree: { "src/new.txt": "old\n" },
    });
    expect(status).toEqual({ ...DONE, toolCalls: 1, toolDenied: 1 });
    expect(get("patch.diff").match(/^diff .*$/gm)).toEqual(["src/new.txt", "src/value.txt", "test/note.txt"].map((f) => `diff --git a/${f} b/${f}`));
    expect(get("report.txt")).toBe("I did it.\n");
    expect(get("check.log")).toBe("check\ntwo\nnew\nthe check\n");
    expect(must(["cat", "/srv/check/test/note.txt"])).toBe("the check\n");
  });

  test("gives the agent the preamble, the task, the last round's findings and the task's limits", async () => {
    await job({ prompt: "true", feedback: "true # a finding\n" });
    const prompt = must(["cat", "/home/agent/prompt"]);
    expect(prompt).toStartWith("You are working in a sealed sandbox.");
    expect(prompt).toEndWith("\nThe task:\ntrue\n\nFindings and logs from the last round:\ntrue # a finding\n");
    const args = must(["cat", "/home/agent/args"]);
    expect(args).toStartWith("-p\n--permission-mode\n");
    expect(args).toEndWith("--model\nclaude-opus-5-6\n--effort\nhigh\n--max-turns\n300\n");
  });

  test("reports an agent that ends with an error", async () => {
    expect((await job({ prompt: "exit 1" })).status).toEqual({ ...DONE, agentExit: 1 });
  });

  test("ends an agent whose stream is full, and says so though it would have ended well", async () => {
    must(["sed", "-i", "s/keep_stream 200000000/keep_stream 1000/", SBX]);
    try {
      const { status, get } = await job({ prompt: "trap '' PIPE; seq 1000 || true; sleep 15; echo two > src/value.txt; exit 0" });
      expect(status).toEqual({ ...DONE, streamFull: true, agentExit: expect.any(Number) });
      expect(get("patch.diff")).toBe(""); expect(get("stream.jsonl")).toHaveLength(1000);
    } finally { must(["install", "-m", "755", join(import.meta.dir, "sbx"), "/opt/sandbox/"]); }
  });

  test("stops an agent at its time limit, even one that says it ended well", async () => {
    const { status } = await job({ prompt: "trap 'exit 0' TERM; sleep 987654 & wait", agentSeconds: 2 });
    expect(status).toEqual({ ...DONE, agentExit: expect.any(Number) });
    expect(status.agentExit).not.toBe(0);
  });

  test("leaves nothing running that the agent started", async () => {
    const lasting = [
      "setsid nohup sleep 987654 > /dev/null 2>&1 &",
      "loginctl enable-linger agent; sleep 1; XDG_RUNTIME_DIR=/run/user/$(id -u) systemd-run --user sleep 987654",
      "echo '* * * * * sleep 987654' | crontab -",
      "true",
    ];
    expect((await job({ prompt: lasting.join("\n") })).status).toEqual(DONE);
    expect(root(["pgrep", "-u", "agent"]).out).toBe("");
    expect(root(["crontab", "-l", "-u", "agent"]).code).not.toBe(0);
  });

  test.each(["TERM", "HUP", "INT", "KILL"])("does not read a check or an agent ended by SIG%s as a success", async (signal) => {
    const stop = `kill -${signal} 0; sleep 5`;
    const { status } = await job({ prompt: stop, check: { ...CHECK, command: ["sh", "-c", stop] } });
    expect(status.stage).toBe("done");
    for (const code of [status.agentExit, status.checkBefore, status.check]) expect(code).not.toBe(0);
  });

  test("runs the check command as it was written", async () => {
    const { status, get } = await job({ prompt: "true", check: { ...CHECK, command: ["sh", "-c", 'x=5; echo "$x $$HOME ${x}"'] } });
    expect(status).toEqual(DONE);
    expect(get("check.log")).toMatch(/^5 \d+HOME 5\n$/);
  });

  test("keeps the end of a long check log, within the runner's limit", async () => {
    const { status, get } = await job({ prompt: "true", check: { ...CHECK, command: ["sh", "-c", "seq 400000; exit 7"] } });
    expect(status).toEqual({ ...DONE, checkBefore: 7, check: 7 });
    const log = get("check.log");
    expect(log.length).toBeLessThanOrEqual(1_000_000);
    expect(log).toEndWith("\n400000\n");
  });

  test("does not let the agent's git settings shape the patch", async () => {
    const { get } = await job({
      prompt: "git config filter.f.clean 'echo filtered'; git config core.fsmonitor 'touch /tmp/fired'; echo '*.txt filter=f' > .gitattributes; echo two > src/value.txt; git add -A; git commit -qm own",
    });
    expect(get("patch.diff")).toContain("\n-one\n+two\n");
    expect(get("patch.diff")).not.toContain("filtered");
  });

  test("does not let the agent swap the work folder for one that only root can read", async () => {
    const secret = must(["mktemp", "-d", "/srv/root-only-XXXXXX"]).trim();
    must(["sh", "-c", `echo planted > ${secret}/file; chmod 600 ${secret}/file`]);
    try {
      const { get } = await job({ prompt: `mv /work/repo /work/away && ln -s ${secret} /work/repo; true` });
      expect(get("patch.diff")).toBe("");
      expect(must(["stat", "-c", "%F", "/work/repo"])).toBe("directory\n");
    } finally {
      must(["rm", "-rf", secret]);
    }
  });

  test("shows the check no temporary file, shared memory or queue that the agent left", async () => {
    must(["install", "-d", "-m", "1777", "/run/lock", "/var/crash"]);
    const places = ["/tmp", "/var/tmp", "/dev/shm", "/dev/mqueue", "/run/lock", "/var/crash"], left = places.map((place) => `${place}/left-by-agent`).join(" ");
    const { get } = await job({ prompt: `touch ${left} 2> /dev/null; ipcmk -Q > /dev/null; true`, check: { ...CHECK, command: ["sh", "-c", `ls ${left} 2> /dev/null; tail -n +2 /proc/sysvipc/msg; true`] } });
    expect(get("check.log")).toBe("");
  });

  test("never calls it done when the task names no check file", async () => {
    // With no names, git archive would put every base file back and the check would pass on none of the agent's work.
    const { status } = await job({ prompt: "echo two > src/value.txt", check: { command: ["true"], files: [] } });
    expect(status).toEqual({ ...DONE, stage: "unpack", agentExit: -1, checkBefore: -1, check: -1 });
  });

  test("counts past a line of output that is no object", async () => {
    const { status } = await job({ prompt: `${LINES}\necho not json; echo '{"type":"assistant","message":"text"}'; echo 5` });
    expect(status).toEqual({ ...DONE, toolCalls: 1, toolDenied: 1 });
  });

  test("says where it stopped when the install fails", async () => {
    const { status } = await job({ prompt: "true", tree: { "src/no-install": "" } });
    expect(status).toEqual({ ...DONE, stage: "install", agentExit: -1, check: -1 });
  });
});
