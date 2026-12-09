import { existsSync } from "node:fs";
import path from "node:path";
import { Effect } from "effect";
import { selected } from "../rotation.ts";
import { inventory, type Root, unknownAs } from "../storage.ts";

const [installation] = Bun.argv.slice(2);
if (installation === undefined) {
  process.stderr.write("usage: bun storage-doctor.ts <installation>\n");
  process.exit(2);
}

const mirror = path.join(installation, "mirror");
const roots: Array<Root> = existsSync(mirror) ? [{ kind: "mirror", path: mirror, storeName: "mirror.db" }] : [];
for (const kind of ["profile", "staging", "media"] as const) {
  const root = path.join(installation, kind);
  if (existsSync(root)) roots.push({ kind, path: root });
}

const found = await Effect.runPromise(inventory({ roots, selected: (account) => Effect.map(selected(path.join(mirror, account)), (selector) => selector?.generation) }));

const engineStopped = unknownAs("engineStopped");
process.stdout.write(
  `${JSON.stringify({
    roots: roots.map(({ kind }) => kind),
    destinations: found.destinations.map((destination) => ({ ...destination, quota: engineStopped })),
    items: found.items.map(({ identity: _identity, ...item }) => ({ ...item, file: path.relative(installation, item.file) })),
    leases: engineStopped,
    reclaim: engineStopped,
  })}\n`,
);
