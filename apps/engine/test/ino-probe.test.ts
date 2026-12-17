import { test } from "bun:test";
import { copyFileSync, lstatSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

test("ino probe", () => {
const directory = mkdtempSync(path.join(tmpdir(), "ino-probe-"));
const file = path.join(directory, "journal.db");
writeFileSync(file, new Uint8Array(64 * 1024).fill(7));
let numberSame = 0;
let bigintSame = 0;
const rounds = 200;
for (let round = 0; round < rounds; round++) {
  const before = lstatSync(file);
  const beforeBig = lstatSync(file, { bigint: true });
  copyFileSync(file, `${file}.copy`);
  renameSync(`${file}.copy`, file);
  const after = lstatSync(file);
  const afterBig = lstatSync(file, { bigint: true });
  const n = before.dev === after.dev && before.ino === after.ino;
  const b = beforeBig.dev === afterBig.dev && beforeBig.ino === afterBig.ino;
  if (n) numberSame++;
  if (b) bigintSame++;
  if (round < 5 || n || b) console.log(JSON.stringify({ round, dev: before.dev, ino: [before.ino, after.ino], big: [beforeBig.ino.toString(16), afterBig.ino.toString(16)], safe: Number.isSafeInteger(before.ino), n, b }));
}
console.log(JSON.stringify({ platform: process.platform, bun: Bun.version, rounds, numberSame, bigintSame }));
rmSync(directory, { recursive: true, force: true });
});
