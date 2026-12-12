import { createHmac } from "node:crypto";
import type { CatalogError } from "@ownmcp/contracts/errors";
import type { Bytes, ReclaimReceipt, StorageShown } from "@ownmcp/contracts/storage";
import type { Fence } from "@ownmcp/mirror/fence";
import type { Handles } from "@ownmcp/mirror/lifetime";
import { borrowedPages, inventory, isKnown, type Item, selectedFrom } from "@ownmcp/mirror/storage";
import { installedRoots, storeName } from "@ownmcp/mirror/storage-doctor";
import { makeReclaimer } from "@ownmcp/mirror/storage-reclaim";
import { Effect } from "effect";

export interface StorageLayout {
  readonly root: string;
  readonly ledger: string;
  readonly directoryOf: (account: string) => string;
  readonly fileOf: (account: string, generation: string) => string;
}

export interface StorageOptions {
  readonly handles: Handles;
  readonly fence: Fence;
  readonly installation: string;
  readonly layout: StorageLayout;
  readonly secret: Uint8Array;
}

const summed = (values: ReadonlyArray<Bytes>): Bytes => values.reduce<Bytes>((total, value) => (isKnown(total) ? (isKnown(value) ? total + value : value) : total), 0);

const categoriesOf = (items: ReadonlyArray<Item>) =>
  [...new Set(items.map((item) => item.category))].map((category) => {
    const members = items.filter((item) => item.category === category);
    return {
      category,
      files: members.length,
      apparent: summed(members.map((item) => item.apparent)),
      allocated: summed(members.map((item) => item.allocated)),
      payload: summed(members.map((item) => item.payload)),
      reusable: summed(members.map((item) => item.reusable)),
    };
  });

const mixedDestinations: CatalogError = {
  _tag: "InputInvalid",
  details: [{ origin: "core", text: "The selections lie on more than one destination. Reclaim the selections of one destination per call." }],
  paths: ["/selections"],
};

export const makeStorage = ({ handles, fence, installation, layout, secret }: StorageOptions) => {
  const pages = borrowedPages(handles, layout.fileOf);
  const selected = selectedFrom(layout.directoryOf, fence.lifetimes);
  const reclaimer = makeReclaimer({
    root: { kind: "mirror", path: layout.root, storeName },
    secret,
    ledger: layout.ledger,
    installation,
    lease: handles,
    owners: fence,
    selected,
    usable: (account, generation) => Effect.map(pages(account, generation), (read) => read !== undefined),
  });
  const destinationOf = (device: string) => createHmac("sha256", secret).update(JSON.stringify(["destination", device])).digest("base64url").slice(0, 22);

  const show = Effect.gen(function* () {
    const found = yield* inventory({ roots: yield* installedRoots(installation), selected, pages });
    const offered = yield* reclaimer.selections;
    return {
      destinations: found.destinations.map((destination) => ({
        id: destinationOf(destination.id),
        available: destination.available,
        quota: destination.quota,
        apparent: destination.apparent,
        allocated: destination.allocated,
        categories: categoriesOf(found.items.filter((item) => item.destination === destination.id)),
      })),
      selections: offered.map((selection) => ({ id: selection.id, destination: destinationOf(selection.destination), releases: selection.releases, exclusive: selection.exclusive })),
    } satisfies StorageShown;
  });

  const reclaim = (selections: ReadonlyArray<string>, admit: (owners: ReadonlyArray<string | undefined>) => Effect.Effect<void, CatalogError>) =>
    reclaimer.reclaim(selections, admit).pipe(
      Effect.catchTag("ReclaimRefused", () => Effect.fail(mixedDestinations)),
      Effect.map(
        ({ completed, remaining, skipped, capacity }) =>
          ({ completed, remaining, skipped, capacity: { destination: capacity.destination === undefined ? null : destinationOf(capacity.destination), available: capacity.available } }) satisfies ReclaimReceipt,
      ),
    );

  return { show, reclaim, recovered: reclaimer.recovered };
};

export type Storage = ReturnType<typeof makeStorage>;
