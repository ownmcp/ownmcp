import type { CatalogError } from "@ownmcp/contracts/errors";
import { LostState, type MissingStore, type ReclaimReceipt, type StorageChecked, type StorageReclaim, type StorageRenew, type StorageRenewal, type StorageShown } from "@ownmcp/contracts/storage";
import { grantDenied, managesAccount } from "@ownmcp/core/grant";
import { type Admit, ownerAdmits } from "@ownmcp/mirror/storage-reclaim";
import { Clock, DateTime, Effect, Option, Schema } from "effect";
import { Installed } from "./accounts.ts";
import { Accounts } from "./admission.ts";
import { listAccounts } from "./catalog-actions.ts";
import { Mirror, type MirrorState, storeLockedBy } from "./daemon.ts";
import { DeviceStores, resumed } from "./platform.ts";
import { Principal, Profiles, stdio } from "./profiles.ts";
import { usedUpByRenewal } from "./settings.ts";

const notReported = { apparent: { unknown: "notReported" }, allocated: { unknown: "notReported" } } as const;

const absent: MirrorState = { _tag: "Absent" };

export const mirrorSeen = Effect.flatMap(Effect.serviceOption(Mirror), Option.match({ onNone: () => Effect.succeed(absent), onSome: ({ current }) => current }));

const mirrorState = Effect.andThen(resumed, mirrorSeen);

const managedBy = (profiles: Profiles, accounts: Accounts["Service"], profile: string) =>
  Effect.gen(function* () {
    const grant = yield* profiles.grant(stdio(profile));
    const held = yield* accounts.current;
    return (owner: string | undefined) => owner !== undefined && managesAccount(grant, held, owner);
  });

export const showStorage = Effect.gen(function* () {
  const mirror = yield* mirrorState;
  if (mirror._tag === "Unavailable") return yield* Effect.fail(storeLockedBy(mirror.cause));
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
    if (mirror._tag === "Unavailable") return yield* Effect.fail(storeLockedBy(mirror.cause));
    return yield* mirror.storage.reclaim(selections, admit);
  });

const lostWith: { readonly [S in MissingStore["store"]]: MissingStore["lost"] } = {
  journal: ["sent_record", "used_limits", "site_waits", "repeat_guard", "stored_answers"],
  settings: ["own_limits", "working_times", "earlier_settings"],
  accounts: ["sign_ins"],
  account_list: ["account_states"],
};

const usedLimits = Effect.gen(function* () {
  const { known, integrationOf } = yield* Installed;
  const accounts = yield* Effect.orElseSucceed(known, () => []);
  const now = yield* Clock.currentTimeMillis;
  return accounts.flatMap(({ account, integration }) =>
    Option.match(integrationOf(integration), { onNone: () => [], onSome: ({ recipe }) => usedUpByRenewal(recipe.document.limits, now).map((limit) => ({ account, integration, ...limit })) }),
  );
});

const isLost = Schema.is(LostState);

const storesOfOwner = Effect.gen(function* () {
  if ((yield* Principal)._tag !== "Owner") return yield* Effect.fail(grantDenied);
  return yield* Effect.serviceOption(DeviceStores);
});

export const checkStorage = Effect.gen(function* () {
  const stores = yield* storesOfOwner;
  const seen = Option.isNone(stores) ? [] : yield* stores.value.look;
  return { stores: seen.map(({ file: _file, renewedAt, ...store }) => ({ ...store, renewedAt: renewedAt === undefined ? null : DateTime.makeUnsafe(renewedAt) })) } satisfies StorageChecked;
});

export const renewStorage = ({ store }: StorageRenew) =>
  Effect.gen(function* () {
    const stores = yield* storesOfOwner;
    if (Option.isNone(stores)) return yield* Effect.fail(storeLockedBy(undefined));
    const { look, renew } = stores.value;
    if (store !== undefined) yield* renew(store);
    const left = (yield* look).flatMap(({ renewedAt: _renewedAt, reason: _reason, state, ...held }) => (isLost(state) ? [{ ...held, state, lost: lostWith[held.store] }] : []));
    const ofJournal = store === "journal" || left.some((held) => held.store === "journal");
    return { renewed: store ?? null, missing: left, usedLimits: ofJournal ? yield* usedLimits : [] } satisfies StorageRenewal;
  });
