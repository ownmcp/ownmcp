import { mkdtempSync, rmdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { replacedByBun } from "../../src/bridge/replaced.ts";

const marker = "node-fetch";
const around = 1_500;
const longest = 40;
const shape = /^(?:@[a-z0-9-]+\/)?[a-z0-9][a-z0-9.-]*(?:\/[a-z0-9.-]+)*$/;

const binary = Buffer.from(await Bun.file(process.execPath).arrayBuffer());
const names = new Set<string>([...replacedByBun, ...binary.toString("latin1").matchAll(/[a-z0-9@./-]{2,60}/g).map(([run]) => run).filter((run) => shape.test(run))]);
for (let at = binary.indexOf(marker); at !== -1; at = binary.indexOf(marker, at + 1)) {
  const zone = binary.toString("latin1", Math.max(0, at - around), at + around);
  for (const { 0: run } of zone.matchAll(/[a-z0-9@./-]+/g))
    for (let from = 0; from < run.length; from++)
      for (let size = 2; size <= Math.min(longest, run.length - from); size++) {
        const name = run.slice(from, from + size);
        if (shape.test(name)) names.add(name);
      }
}

const nowhere = mkdtempSync(path.join(tmpdir(), "ownmcp-names-"));
const isReplaced = (name: string) => {
  try {
    const found = Bun.resolveSync(name, nowhere);
    return !path.isAbsolute(found) && !found.startsWith("node:") && !found.startsWith("bun:") && !found.startsWith("internal/") && found !== "bun";
  } catch {
    return false;
  }
};
console.log(JSON.stringify([...names].filter(isReplaced).toSorted()));
rmdirSync(nowhere);
