import type { CatalogError } from "@ownmcp/contracts/errors";
import type { ReclaimReceipt, StorageReclaim, StorageShown } from "@ownmcp/contracts/storage";
import { grantDenied, managesAccount } from "@ownmcp/core/grant";
import { type Admit, ownerAdmits } from "@ownmcp/mirror/storage-reclaim";
import { Effect, Option } from "effect";
import { Accounts } from "./admission.ts";
import { listAccounts } from "./catalog-actions.ts";
import { Mirror, type MirrorState } from "./daemon.ts";
import { DeviceStores } from "./platform.ts";
import { Principal, Profiles, stdio } from "./profiles.ts";

const storeLocked: CatalogError = { _tag: "StoreLocked" };

const notReported = { apparent: { unknown: "notReported" }, allocated: { unknown: "notReported" } } as const;

const absent: MirrorState = { _tag: "Absent" };

const reopened = Effect.flatMap(Effect.serviceOption(DeviceStores), Option.match({ onNone: () => Effect.void, onSome: (stores) => stores.reopened }));

const mirrorState = Effect.andThen(
  reopened,
  Effect.flatMap(Effect.serviceOption(Mirror), Option.match({ onNone: () => Effect.succeed(absent), onSome: ({ current }) => current })),
);

const managedBy = (profiles: Profiles, accounts: Accounts["Service"], profile: string) =>
  Effect.gen(function* () {
    const grant = yield* profiles.grant(stdio(profile));
    const held = yield* accounts.current;
    return (owner: string | undefined) => owner !== undefined && managesAccount(grant, held, owner);
  });

export const showStorage = Effect.gen(function* () {
  const mirror = yield* mirrorState;
  if (mirror._tag === "Unavailable") return yield* Effect.fail(storeLocked);
  const selectors = (yield* listAccounts).accounts.map(({ selector }) => selector);
  if (mirror._tag === "Absent") return { destinations: [], selections: [], accounts: selectors.map((selector) => ({ selector, ...notReported })), other: notReported } satisfies StorageShown;
  const principal = yield* Principal;
  return yield* mirror.storage.show(selectors, principal._tag === "Owner" ? () => true : yield* managedBy(yield* Profiles, yield* Accounts, principal.profile));
});

const admission = Effect.gen(function* () {
  const principal = yield* Principal;
  if (principal._tag === "Owner") return ownerAdmits;
  const profiles = yield* Profiles;
  const profile = yield* profiles.find(principal.profile);
  if (Option.isNone(profile) || !profile.value.desktopControl) return yield* Effect.fail(grantDenied);
  const accounts = yield* Accounts;
  const admit: Admit<CatalogError> = (owners) =>
    Effect.flatMap(managedBy(profiles, accounts, principal.profile), (manages) => (owners.every(manages) ? Effect.void : Effect.fail(grantDenied)));
  return admit;
});

export const reclaimStorage = ({ selections }: StorageReclaim) =>
  Effect.gen(function* () {
    const admit = yield* admission;
    const mirror = yield* mirrorState;
    if (mirror._tag === "Absent") {
      yield* admit(selections.map(() => undefined));
      return { completed: [], remaining: [], skipped: selections.map((id) => ({ id, reason: "Unknown" as const })), capacity: { destination: null, available: { unknown: "notReported" as const } } } satisfies ReclaimReceipt;
    }
    if (mirror._tag === "Unavailable") return yield* Effect.fail(storeLocked);
    return yield* mirror.storage.reclaim(selections, admit);
  });
