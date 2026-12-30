// Which files of this folder a machine is built from, as one hash. The machine carries the hash of the files it was
// built from, and start compares. image/worker-setup.sh has the same steps as files_hash.
import { readFileSync } from "node:fs";
import { join } from "node:path";

export type Machine = "gateway" | "worker";
// Byte for byte, except that a checkout with Windows line ends counts as the same.
const read = (root: string, name: string) => Buffer.from(readFileSync(join(root, name)).filter((byte) => byte !== 13));
const sha256 = (bytes: Uint8Array | string) => new Bun.CryptoHasher("sha256").update(bytes).digest("hex");

export function filesOf(machine: Machine, root = import.meta.dir): string[] {
  return read(root, `image/${machine}.files`).toString().split("\n").filter((name) => name !== "");
}

export function filesHash(machine: Machine, root = import.meta.dir): string {
  return sha256(filesOf(machine, root).map((name) => `${sha256(read(root, name))} ${name}\n`).join(""));
}
