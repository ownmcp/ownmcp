import { closeSync, openSync, readFileSync, readSync } from "node:fs";

const partBytes = 8_388_608;
const mostBytes = 2_147_483_648;

const regions = () =>
  readFileSync("/proc/self/maps", "utf8")
    .split("\n")
    .flatMap((line) => {
      const [, from = "", to = ""] = /^([0-9a-f]+)-([0-9a-f]+) rw/u.exec(line) ?? [];
      const region = { from: Number.parseInt(from, 16), to: Number.parseInt(to, 16) };
      return region.to - region.from > 0 && region.to - region.from <= mostBytes ? [region] : [];
    });

const countIn = (bytes: Buffer, searched: Uint8Array) => {
  let count = 0;
  for (let at = bytes.indexOf(searched); at >= 0; at = bytes.indexOf(searched, at + 1)) count += 1;
  return count;
};

export const memoryHolds = (searched: Uint8Array) => {
  Bun.gc(true);
  const memory = openSync("/proc/self/mem", "r");
  const part = Buffer.alloc(partBytes);
  let count = 0;
  try {
    for (const { from, to } of regions()) {
      for (let at = from; at < to; at += partBytes - searched.length + 1) {
        try {
          count += countIn(part.subarray(0, readSync(memory, part, 0, Math.min(partBytes, to - at), at)), searched);
          part.fill(0);
        } catch {
          break;
        }
      }
    }
    return count;
  } finally {
    closeSync(memory);
  }
};
