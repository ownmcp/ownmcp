import { lstatSync, readdirSync } from "node:fs";
import path from "node:path";
import { Effect } from "effect";
import { selected } from "./rotation.ts";
import { type Bytes, type Category, type Copy, type Destination, inventory, type Item, type Root, type Share, sharesOf, summed, type Unknown, unknownAs } from "./storage.ts";
import { reclaimableIn } from "./storage-reclaim.ts";
import { isSetAside, setAsideIn } from "./store.ts";

export const storeName = "mirror.db";

const plainKinds = ["profile", "staging", "media"] as const;

export interface AccountProfile {
  readonly account: string;
  readonly root: string;
}

const isPresent = (root: string) => {
  try {
    return lstatSync(root, { throwIfNoEntry: false }) !== undefined;
  } catch {
    return true;
  }
};

const namesIn = (directory: string) => {
  try {
    return new Map(readdirSync(directory).map((name) => [name, name]));
  } catch {
    return new Map<string, string>();
  }
};

const holdsSetAside = (directory: string) => {
  try {
    return setAsideIn(directory).length > 0;
  } catch {
    return false;
  }
};

export const installedRoots = (installation: string, profiles: ReadonlyArray<AccountProfile> = []) =>
  Effect.sync(() => {
    const roots: Array<Root> = [];
    const mirror = path.join(installation, "mirror");
    const browser = path.join(installation, "browser");
    const kept = path.join(installation, "storage");
    if (isPresent(mirror)) roots.push({ kind: "mirror", path: mirror, storeName });
    if (isPresent(browser)) roots.push({ kind: "profile", path: browser, accounts: new Map(profiles.map(({ account, root }) => [path.basename(root), account])) });
    for (const kind of plainKinds) {
      const root = path.join(installation, kind);
      if (isPresent(root)) roots.push({ kind, path: root });
    }
    for (const owned of ["account", "site"]) {
      const root = path.join(installation, "capture", owned);
      if (isPresent(root)) roots.push({ kind: "capture", path: root, ...(owned === "account" ? { accounts: namesIn(root) } : {}) });
    }
    if (holdsSetAside(kept)) roots.push({ kind: "kept", path: kept, holds: isSetAside });
    return roots;
  });

export interface CopyRow extends Pick<Copy, "account" | "destination" | "releases" | "exclusive"> {
  readonly id: Unknown;
  readonly apparent: Bytes;
}

export interface StorageReport {
  readonly roots: ReadonlyArray<Root["kind"]>;
  readonly destinations: ReadonlyArray<Destination>;
  readonly accounts: ReadonlyArray<Share & { readonly selector: string }>;
  readonly other: Share;
  readonly selections: ReadonlyArray<CopyRow>;
  readonly notes: ReadonlyArray<string>;
  readonly items: ReadonlyArray<Omit<Item, "identity">>;
  readonly leases: Bytes;
  readonly reclaim: Bytes;
}

const notes = [
  "An account row covers each account with a message store folder on this device, also an account that was removed from OwnMCP.",
  "A browser folder counts in the row of an account only if it has the name of that account. Every other browser folder counts in other files.",
  "A copy has a row of its own only for an account with a selector file. Every other copy counts in the row of its account.",
];

export const storageReport = (installation: string, profiles: ReadonlyArray<AccountProfile> = []) =>
  Effect.gen(function* () {
    const mirror = path.join(installation, "mirror");
    const roots = yield* installedRoots(installation, profiles.filter(({ account }) => isPresent(path.join(mirror, account))));
    const found = yield* inventory({ roots, selected: (account) => Effect.map(selected(path.join(mirror, account)), (selector) => selector?.generation) });
    const engineStopped = unknownAs("engineStopped");
    const copies = reclaimableIn(found);
    const shares = sharesOf(found, copies, [...new Set(found.items.flatMap(({ account }) => (account === undefined ? [] : [account])))].toSorted());
    return {
      roots: [...new Set(roots.map(({ kind }) => kind))],
      destinations: found.destinations.map((destination) => ({ ...destination, quota: engineStopped })),
      accounts: shares.accounts.map(({ account, share }) => ({ selector: account, ...share })),
      other: shares.other,
      selections: copies.map(({ account, destination, exclusive, items }) => ({ id: engineStopped, account, destination, apparent: summed(items.map((item) => item.apparent)), releases: engineStopped, exclusive })),
      notes,
      items: found.items.map(({ identity: _identity, ...item }) => ({ ...item, file: path.relative(installation, item.file) })),
      leases: engineStopped,
      reclaim: engineStopped,
    } satisfies StorageReport;
  });

const shownBytes = (bytes: Bytes) => (typeof bytes === "number" ? String(bytes) : `unknown (${bytes.unknown})`);

const shownShare = ({ apparent, allocated }: Share) => `apparent ${shownBytes(apparent)}, allocated ${shownBytes(allocated)}`;

export const plainReport = (report: StorageReport) => [
  ...report.destinations.flatMap((destination) => {
    const members = report.items.filter((item) => item.destination === destination.id);
    const categories = new Map<Category, number>();
    for (const item of members) categories.set(item.category, (categories.get(item.category) ?? 0) + 1);
    return [
      `destination ${destination.id}: available ${shownBytes(destination.available)}, apparent ${shownBytes(destination.apparent)}, allocated ${shownBytes(destination.allocated)}, quota ${shownBytes(destination.quota)}`,
      ...[...categories].map(([category, files]) => `  ${category}: ${files} files`),
    ];
  }),
  ...report.accounts.map(({ selector, ...share }) => `account ${selector}: ${shownShare(share)}`),
  `other files: ${shownShare(report.other)}`,
  ...report.selections.map(({ account, apparent, releases }) => `copy to reclaim in account ${account}: apparent ${shownBytes(apparent)}, releases ${shownBytes(releases)}`),
  ...report.notes,
];
