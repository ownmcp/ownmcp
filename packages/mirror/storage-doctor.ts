import { existsSync } from "node:fs";
import path from "node:path";
import { Effect } from "effect";
import { selected } from "./rotation.ts";
import { type Bytes, type Category, type Destination, inventory, type Item, type Root, unknownAs } from "./storage.ts";

export const storeName = "mirror.db";

const plainKinds = ["profile", "staging", "media"] as const;

export const installedRoots = (installation: string) =>
  Effect.sync(() => {
    const roots: Array<Root> = [];
    const mirror = path.join(installation, "mirror");
    if (existsSync(mirror)) roots.push({ kind: "mirror", path: mirror, storeName });
    for (const kind of plainKinds) {
      const root = path.join(installation, kind);
      if (existsSync(root)) roots.push({ kind, path: root });
    }
    return roots;
  });

export interface StorageReport {
  readonly roots: ReadonlyArray<Root["kind"]>;
  readonly destinations: ReadonlyArray<Destination>;
  readonly items: ReadonlyArray<Omit<Item, "identity">>;
  readonly leases: Bytes;
  readonly reclaim: Bytes;
}

export const storageReport = (installation: string) =>
  Effect.gen(function* () {
    const roots = yield* installedRoots(installation);
    const mirror = path.join(installation, "mirror");
    const found = yield* inventory({ roots, selected: (account) => Effect.map(selected(path.join(mirror, account)), (selector) => selector?.generation) });
    const engineStopped = unknownAs("engineStopped");
    return {
      roots: roots.map(({ kind }) => kind),
      destinations: found.destinations.map((destination) => ({ ...destination, quota: engineStopped })),
      items: found.items.map(({ identity: _identity, ...item }) => ({ ...item, file: path.relative(installation, item.file) })),
      leases: engineStopped,
      reclaim: engineStopped,
    } satisfies StorageReport;
  });

const shownBytes = (bytes: Bytes) => (typeof bytes === "number" ? String(bytes) : `unknown (${bytes.unknown})`);

export const plainReport = (report: StorageReport) =>
  report.destinations.flatMap((destination) => {
    const members = report.items.filter((item) => item.destination === destination.id);
    const categories = new Map<Category, number>();
    for (const item of members) categories.set(item.category, (categories.get(item.category) ?? 0) + 1);
    return [
      `destination ${destination.id}: available ${shownBytes(destination.available)}, apparent ${shownBytes(destination.apparent)}, allocated ${shownBytes(destination.allocated)}, quota ${shownBytes(destination.quota)}`,
      ...[...categories].map(([category, files]) => `  ${category}: ${files} files`),
    ];
  });
