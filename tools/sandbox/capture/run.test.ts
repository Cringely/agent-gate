// What run.sh refuses before it changes anything. A whole run needs Linux, root and a client.
import { expect, test } from "bun:test";
import { posixBash } from "../../../test/posix-sh";

// Runs script in a folder of its own, with run.sh in $run, and lists that folder afterwards.
function inFolder(script: string, ...args: string[]) {
  const run = Bun.spawnSync([posixBash(), "-c", `set -e
    run=$PWD/run.sh; dir=$(mktemp -d); cd "$dir"; code=0
    ${script} || code=$?
    find . -mindepth 1; cd /; rm -rf "$dir"; exit $code`, "run-test", ...args], { cwd: import.meta.dir });
  return { code: run.exitCode, left: run.stdout.toString(), err: run.stderr.toString() };
}

const NONE = "/no-such-folder";
test.each<[string, string[]]>([
  ["binary", ["claude", "m", `${NONE}/out`, "bash", "V"]],
  ["out dir", [`${NONE}/claude`, "m", "out", "bash", "V"]],
  ["empty out dir", [`${NONE}/claude`, "m", "", "bash", "V"]],
  ["home", [`${NONE}/claude`, "m", `${NONE}/out`, "bash", "V", "home"]],
  ["work folder", [`${NONE}/claude`, "m", `${NONE}/out`, "bash", "V", "", "./work"]],
])("a relative path is refused: %s", (_, args) => {
  const { code, left, err } = inFolder('bash "$run" "$@"', ...args);
  expect(err).toContain("must start with /");
  expect([code, left]).toEqual([2, ""]);
});

test("an out dir that exists is refused and left as it is", () => {
  const { code, left } = inFolder(`mkdir out; bash "$run" ${NONE}/claude m "$PWD/out" bash V`);
  expect([code, left.trim()]).toEqual([1, "./out"]);
});
