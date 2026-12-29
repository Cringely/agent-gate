import { expect, test } from "bun:test";
import { parseGatectl } from "./gatectl";

test.each(["open", "close", "status", "probe"] as const)("%s is a command", (word) => expect(parseGatectl(word)).toBe(word));
test.each([
  ["a second command", "status; id"], ["a space after it", "status "], ["a space before it", " status"], ["capitals", "Status"],
  ["a line break after it", `status${String.fromCharCode(10)}`], ["two words", "open close"], ["an inherited name", "constructor"], ["nothing", ""], ["no command at all", undefined],
])("%s is refused", (_n, command) => expect(parseGatectl(command)).toBeNull());

const run = (command: string | undefined, stdin = "") => {
  const { SSH_ORIGINAL_COMMAND: _, ...env } = process.env;
  const end = Bun.spawnSync([process.execPath, `${import.meta.dir}/gatectl.ts`], { env: command === undefined ? env : { ...env, SSH_ORIGINAL_COMMAND: command }, stdin: Buffer.from(stdin) });
  return { exit: end.exitCode, out: end.stdout.toString() };
};
const line = (answer: object) => `${JSON.stringify(answer)}${String.fromCharCode(10)}`;
test.each([["no command", undefined], ["a second command", "status; id"]])("%s ends with exit 2", (_n, command) =>
  expect(run(command)).toEqual({ exit: 2, out: line({ error: "unknown" }) }));
test("more than 1024 bytes are refused, not cut short", () =>
  expect(run("open", "x".repeat(1025))).toEqual({ exit: 2, out: line({ error: "bad-request" }) }));
// There is no broker on the machine that runs the tests.
test.each(["open", "close", "status"])("%s without a broker says so and ends with exit 1", (command) =>
  expect(run(command, "{}")).toEqual({ exit: 1, out: line({ error: "broker" }) }));
test("a probe that could not be sent is an error, never blocked", () =>
  expect(run("probe")).toEqual({ exit: 1, out: line({ error: "probe" }) }));
