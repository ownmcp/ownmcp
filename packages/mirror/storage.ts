import { type BigIntStats, closeSync, fsyncSync, lstatSync, openSync, readdirSync, realpathSync, type StatsFs, statfsSync } from "node:fs";
import path from "node:path";
import { Effect, Exit } from "effect";
import type { SqlClient } from "effect/sql";
import type { LifetimeRow } from "./fence.ts";
import type { Handles } from "./lifetime.ts";
import { copyFiles, copyOf } from "./migrate.ts";
import { selected, selectorName, stagedSelectorName } from "./rotation.ts";
import { pragmaNumber, storeFiles } from "./store.ts";

export type UnknownReason = "unreadable" | "notReported" | "storeClosed" | "engineStopped";
export interface Unknown {
  readonly unknown: UnknownReason;
}
export type Bytes = number | Unknown;

export const unknownAs = (reason: UnknownReason): Unknown => ({ unknown: reason });
export const isKnown = (bytes: Bytes): bytes is number => typeof bytes === "number";

export const summed = (values: ReadonlyArray<Bytes>): Bytes => values.reduce<Bytes>((total, value) => (isKnown(total) ? (isKnown(value) ? total + value : value) : total), 0);

export type Category = "database" | "wal" | "shm" | "journal" | "migrationCopy" | "stagedGeneration" | "selector" | "temporary" | "tombstone" | "unattributed" | "profile" | "staging" | "media" | "kept" | "capture";

export type MirrorRoot = { readonly kind: "mirror"; readonly path: string; readonly storeName: string };
export type PlainRoot = { readonly kind: "profile" | "staging" | "media" | "kept" | "capture"; readonly path: string; readonly accounts?: ReadonlyMap<string, string>; readonly holds?: (name: string) => boolean };
export type Root = MirrorRoot | PlainRoot;

export interface Host {
  readonly lstat: (file: string) => BigIntStats;
  readonly statfs: (directory: string) => StatsFs;
  readonly readdir: (directory: string) => ReadonlyArray<string>;
  readonly realpath: (file: string) => string;
  readonly syncDirectory: (directory: string) => void;
}

export const nodeHost: Host = {
  lstat: (file) => lstatSync(file, { bigint: true }),
  statfs: (directory) => statfsSync(directory),
  readdir: (directory) => readdirSync(directory),
  realpath: (file) => realpathSync(file),
  syncDirectory: (directory) => {
    const handle = openSync(directory, "r");
    try {
      fsyncSync(handle);
    } finally {
      closeSync(handle);
    }
  },
};

export interface Pages {
  readonly pageSize: number;
  readonly pageCount: number;
  readonly freelist: number;
}

export type PageReader = (account: string, generation: string) => Effect.Effect<Pages | undefined>;

export const pagesOf = (sql: SqlClient.SqlClient) =>
  Effect.gen(function* () {
    return { pageSize: yield* pragmaNumber(sql, "page_size"), pageCount: yield* pragmaNumber(sql, "page_count"), freelist: yield* pragmaNumber(sql, "freelist_count") } satisfies Pages;
  });

const sameFile = (left: string, right: string) => {
  try {
    return realpathSync(left) === realpathSync(right);
  } catch {
    return false;
  }
};

export const borrowedPages =
  (handles: Pick<Handles, "borrow">, fileOf: (account: string, generation: string) => string): PageReader =>
  (account, generation) =>
    handles
      .borrow(account, ({ sql }) =>
        Effect.gen(function* () {
          const [main] = yield* sql<{ readonly file: string }>`SELECT file FROM pragma_database_list WHERE name = 'main'`;
          return main !== undefined && sameFile(main.file, fileOf(account, generation)) ? yield* pagesOf(sql) : undefined;
        }),
      )
      .pipe(Effect.orElseSucceed(() => undefined));

export const selectedFrom =
  <E>(directoryOf: (account: string) => string, lifetimes: Effect.Effect<ReadonlyArray<LifetimeRow>, E>) =>
  (account: string) =>
    Effect.gen(function* () {
      const read = yield* Effect.exit(selected(directoryOf(account)));
      if (Exit.isFailure(read)) return undefined;
      if (read.value !== undefined) return read.value.generation;
      const rows = yield* Effect.orElseSucceed(lifetimes, () => []);
      return rows.find((row) => row.account === account)?.generation;
    });

export interface Item {
  readonly root: Root["kind"];
  readonly category: Category;
  readonly account: string | undefined;
  readonly generation: string | undefined;
  readonly file: string;
  readonly destination: string;
  readonly identity: string | undefined;
  readonly apparent: Bytes;
  readonly allocated: Bytes;
  readonly payload: Bytes;
  readonly reusable: Bytes;
  readonly shared: boolean;
}

export interface Destination {
  readonly id: string;
  readonly filesystem: number | undefined;
  readonly available: Bytes;
  readonly quota: Bytes;
  readonly apparent: Bytes;
  readonly allocated: Bytes;
}

export type CopyKind = "migrationCopy" | "stagedGeneration" | "stagedSelector";

export interface Copy {
  readonly kind: CopyKind;
  readonly account: string;
  readonly generation: string | undefined;
  readonly primary: string;
  readonly items: ReadonlyArray<Item>;
  readonly destination: string;
  readonly releases: Bytes;
  readonly exclusive: "known" | "unknown";
}

export interface Inventory {
  readonly items: ReadonlyArray<Item>;
  readonly destinations: ReadonlyArray<Destination>;
  readonly selected: ReadonlyMap<string, string | undefined>;
  readonly copies: ReadonlyArray<Copy>;
  readonly accountsListed: boolean;
}

export interface InventoryOptions {
  readonly roots: ReadonlyArray<Root>;
  readonly selected: (account: string) => Effect.Effect<string | undefined>;
  readonly pages?: PageReader;
  readonly host?: Host;
}

const exclusiveFilesystems = new Set([0xef53, 0x01021994]);

export const identityOf = (stats: BigIntStats) => `${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeNs}`;

const allocatedOf = (stats: BigIntStats): Bytes => (process.platform === "win32" ? unknownAs("notReported") : Number(stats.blocks) * 512);

export const availableAt = (directory: string, host: Host = nodeHost) =>
  Effect.sync((): { readonly available: Bytes; readonly filesystem: number | undefined } => {
    try {
      const stats = host.statfs(directory);
      return { available: Number(stats.bavail) * Number(stats.bsize), filesystem: Number(stats.type) };
    } catch {
      return { available: unknownAs("unreadable"), filesystem: undefined };
    }
  });

interface Placed {
  readonly root: Root["kind"];
  readonly category: Category;
  readonly account?: string | undefined;
  readonly generation?: string;
}

interface Found {
  readonly file: string;
  readonly placed: Placed;
  readonly stats: BigIntStats | undefined;
  readonly listed: boolean;
}

const isAbsent = (error: unknown) => error instanceof Error && "code" in error && error.code === "ENOENT";

const sidecars = (file: string) => ({ ...storeFiles(file), journal: `${file}-journal` });

export const copyPaths = (root: MirrorRoot, account: string, generation: string) => {
  const store = path.join(root.path, account, generation, root.storeName);
  return { store, migration: copyOf(store) };
};

export const stagedSelectorOf = (root: MirrorRoot, account: string) => path.join(root.path, account, stagedSelectorName);

const placeInGeneration = (root: MirrorRoot, account: string, generation: string, file: string, selected: string | undefined): Placed => {
  const { store, migration } = copyPaths(root, account, generation);
  const live = selected === undefined || selected === generation;
  const base = { root: "mirror" as const, account, generation };
  if (path.basename(file).includes(".reclaim-")) return { ...base, category: "tombstone" };
  const own = sidecars(store);
  if (file === own.store) return { ...base, category: live ? "database" : "stagedGeneration" };
  if (file === own.wal) return { ...base, category: live ? "wal" : "stagedGeneration" };
  if (file === own.shm) return { ...base, category: live ? "shm" : "stagedGeneration" };
  if (file === own.journal) return { ...base, category: live ? "journal" : "stagedGeneration" };
  if (Object.values(sidecars(migration)).includes(file) || copyFiles(store).includes(file)) return { ...base, category: "migrationCopy" };
  return { ...base, category: "unattributed" };
};

const placeInAccount = (root: MirrorRoot, account: string, file: string): Placed => {
  if (file === path.join(root.path, account, selectorName)) return { root: "mirror", category: "selector", account };
  if (file === stagedSelectorOf(root, account)) return { root: "mirror", category: "temporary", account };
  return { root: "mirror", category: "unattributed", account };
};

const payloadOf = (category: Category, stats: BigIntStats, pages: Pages | undefined): Bytes => {
  if (category === "database") return pages === undefined ? unknownAs("storeClosed") : (pages.pageCount - pages.freelist) * pages.pageSize;
  if (category === "wal" || category === "shm" || category === "journal" || category === "migrationCopy" || category === "stagedGeneration" || category === "tombstone") return unknownAs("notReported");
  return Number(stats.size);
};

const reusableOf = (category: Category, pages: Pages | undefined): Bytes => {
  if (category === "database") return pages === undefined ? unknownAs("storeClosed") : pages.freelist * pages.pageSize;
  if (category === "migrationCopy" || category === "stagedGeneration") return unknownAs("notReported");
  return 0;
};

const kindOf = (category: Category): CopyKind | undefined => {
  if (category === "migrationCopy") return "migrationCopy";
  if (category === "stagedGeneration") return "stagedGeneration";
  if (category === "temporary") return "stagedSelector";
  return undefined;
};

const copiesOf = (mirror: MirrorRoot, items: ReadonlyArray<Item>, destinations: ReadonlyArray<Destination>) => {
  const groups = new Map<string, { readonly kind: CopyKind; readonly account: string; readonly generation: string | undefined; readonly items: Array<Item> }>();
  for (const item of items) {
    const kind = kindOf(item.category);
    if (kind === undefined || item.account === undefined) continue;
    const key = JSON.stringify([kind, item.account, item.generation ?? null]);
    const group = groups.get(key) ?? { kind, account: item.account, generation: item.generation, items: [] };
    group.items.push(item);
    groups.set(key, group);
  }
  return [...groups.values()].map((group): Copy => {
    const paths = group.generation === undefined ? undefined : copyPaths(mirror, group.account, group.generation);
    const primary = paths === undefined ? stagedSelectorOf(mirror, group.account) : group.kind === "migrationCopy" ? paths.migration : paths.store;
    const destination = group.items[0]?.destination ?? "unknown";
    const filesystem = destinations.find((entry) => entry.id === destination)?.filesystem;
    return {
      kind: group.kind,
      account: group.account,
      generation: group.generation,
      primary,
      items: group.items,
      destination,
      releases: summed(group.items.map((item) => (item.shared ? 0 : item.allocated))),
      exclusive: filesystem !== undefined && exclusiveFilesystems.has(filesystem) ? "known" : "unknown",
    };
  });
};

export const inventory = (options: InventoryOptions) =>
  Effect.gen(function* () {
    const host = options.host ?? nodeHost;
    const seenFiles = new Set<string>();
    const seenDirectories = new Set<string>();
    const found: Array<Found> = [];
    const selected = new Map<string, string | undefined>();
    let accountsListed = true;

    const entries = (directory: string) => {
      try {
        return host.readdir(directory).toSorted();
      } catch (error) {
        return isAbsent(error) ? [] : undefined;
      }
    };

    const isGone = (file: string) => {
      try {
        host.lstat(file);
        return false;
      } catch (error) {
        return isAbsent(error);
      }
    };

    const statOf = (file: string, followsLinks = true) => {
      try {
        const real = followsLinks ? host.realpath(file) : file;
        return { real, stats: host.lstat(real) };
      } catch (error) {
        return isAbsent(error) && isGone(file) ? undefined : { real: file, stats: undefined };
      }
    };

    const firstVisit = (real: string) => {
      if (seenDirectories.has(real)) return false;
      seenDirectories.add(real);
      return true;
    };

    const recorded = (file: string, stats: BigIntStats | undefined, placed: Placed) => {
      if (stats !== undefined) {
        const key = `${stats.dev}:${stats.ino}`;
        if (seenFiles.has(key)) return;
        seenFiles.add(key);
      }
      found.push({ file, placed, stats, listed: true });
    };

    const namesIn = (directory: string, real: string, stats: BigIntStats, placed: Placed) => {
      if (!firstVisit(real)) return [];
      const names = entries(real);
      if (names === undefined) found.push({ file: directory, placed, stats, listed: false });
      return names;
    };

    const rootOf = (root: Root, placed: Placed) => {
      const base = statOf(root.path);
      if (base !== undefined && base.stats === undefined) recorded(root.path, undefined, placed);
      if (base === undefined || base.stats?.isDirectory() === false) return { real: root.path, names: [] };
      return { real: base.real, names: base.stats === undefined ? undefined : namesIn(root.path, base.real, base.stats, placed) };
    };

    const walked = (directory: string, real: string, names: ReadonlyArray<string>, place: (file: string) => Placed, followsLinks = true): void => {
      for (const name of names) {
        const file = path.join(directory, name);
        const entry = statOf(path.join(real, name), followsLinks);
        if (entry?.stats?.isDirectory() === true) walked(file, entry.real, namesIn(file, entry.real, entry.stats, place(file)) ?? [], place, followsLinks);
        else if (entry !== undefined && (followsLinks || entry.stats?.isSymbolicLink() !== true)) recorded(file, entry.stats, place(file));
      }
    };

    const mirrorWalked = (root: MirrorRoot) =>
      Effect.gen(function* () {
        const { real, names } = rootOf(root, { root: "mirror", category: "unattributed" });
        if (names === undefined) accountsListed = false;
        for (const account of names ?? []) {
          const accountDirectory = path.join(root.path, account);
          const placed: Placed = { root: "mirror", category: "unattributed", account };
          const accountEntry = statOf(path.join(real, account));
          if (accountEntry !== undefined && accountEntry.stats === undefined) recorded(accountDirectory, undefined, placed);
          if (accountEntry?.stats?.isDirectory() !== true) continue;
          const held = namesIn(accountDirectory, accountEntry.real, accountEntry.stats, placed) ?? [];
          const choice = yield* options.selected(account);
          selected.set(account, choice);
          const place = (file: string) => {
            const [generation, ...inner] = path.relative(accountDirectory, file).split(path.sep);
            if (generation === undefined || inner.length === 0) return placeInAccount(root, account, file);
            return inner.length === 1 ? placeInGeneration(root, account, generation, file, choice) : placed;
          };
          walked(accountDirectory, accountEntry.real, held, place);
        }
      });

    const plainWalked = (root: PlainRoot) => {
      const place = (file: string): Placed => ({ root: root.kind, category: root.kind, account: root.accounts?.get(path.relative(root.path, file).split(path.sep)[0] ?? "") });
      const { real, names } = rootOf(root, place(root.path));
      if (names === undefined && root.accounts !== undefined) accountsListed = false;
      walked(root.path, real, (names ?? []).filter(root.holds ?? (() => true)), place, root.kind !== "profile");
    };

    for (const root of options.roots) {
      if (root.kind === "mirror") yield* mirrorWalked(root);
      else plainWalked(root);
    }

    const items: Array<Item> = [];
    for (const { file, placed, stats, listed } of found) {
      const pages =
        placed.category === "database" && options.pages !== undefined && placed.account !== undefined && placed.generation !== undefined ? yield* options.pages(placed.account, placed.generation) : undefined;
      const unreadable = unknownAs("unreadable");
      const read = listed ? stats : undefined;
      items.push({
        root: placed.root,
        category: placed.category,
        account: placed.account,
        generation: placed.generation,
        file,
        destination: stats === undefined ? "unknown" : String(stats.dev),
        identity: read === undefined ? undefined : identityOf(read),
        apparent: read === undefined ? unreadable : Number(read.size),
        allocated: read === undefined ? unreadable : allocatedOf(read),
        payload: read === undefined ? unreadable : payloadOf(placed.category, read, pages),
        reusable: read === undefined ? unreadable : reusableOf(placed.category, pages),
        shared: read !== undefined && read.nlink > 1n,
      });
    }

    const destinations: Array<Destination> = [];
    for (const id of new Set(items.map((item) => item.destination))) {
      const members = items.filter((item) => item.destination === id);
      const first = members[0];
      const sampled = id === "unknown" || first === undefined ? { available: unknownAs("unreadable"), filesystem: undefined } : yield* availableAt(path.dirname(first.file), host);
      destinations.push({
        id,
        filesystem: sampled.filesystem,
        available: sampled.available,
        quota: unknownAs("notReported"),
        apparent: summed(members.map((item) => item.apparent)),
        allocated: summed(members.map((item) => item.allocated)),
      });
    }

    const mirror = options.roots.find((root): root is MirrorRoot => root.kind === "mirror");
    const copies = mirror === undefined ? [] : copiesOf(mirror, items, destinations);
    return { items, destinations, selected, copies, accountsListed } satisfies Inventory;
  });

export type Share = Pick<Item, "apparent" | "allocated">;

const shareOf = (items: ReadonlyArray<Item>): Share => ({ apparent: summed(items.map((item) => item.apparent)), allocated: summed(items.map((item) => item.allocated)) });

export const sharesOf = ({ items, accountsListed }: Pick<Inventory, "items" | "accountsListed">, offered: ReadonlyArray<Copy>, accounts: ReadonlyArray<string>) => {
  const inSelections = new Set(offered.flatMap((copy) => copy.items));
  const rest = items.filter((item) => !inSelections.has(item));
  const unreadable = { apparent: unknownAs("unreadable"), allocated: unknownAs("unreadable") };
  return {
    accounts: accounts.map((account) => ({ account, share: accountsListed ? shareOf(rest.filter((item) => item.account === account)) : unreadable })),
    other: shareOf(rest.filter((item) => item.account === undefined || !accounts.includes(item.account))),
  };
};
