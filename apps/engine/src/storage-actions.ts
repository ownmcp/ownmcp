import type { CatalogError } from "@ownmcp/contracts/errors";
import type { ReclaimReceipt, StorageReclaim, StorageShown } from "@ownmcp/contracts/storage";
import { grantDenied, managesAccount } from "@ownmcp/core/grant";
import { type Admit, ownerAdmits } from "@ownmcp/mirror/storage-reclaim";
import { Effect, Option } from "effect";
import { Accounts } from "./admission.ts";
import { Mirror, type MirrorState } from "./daemon.ts";
import { Principal, Profiles, stdio } from "./profiles.ts";

const storeLocked: CatalogError = { _tag: "StoreLocked" };

const mirrorState = Effect.map(Effect.serviceOption(Mirror), Option.getOrElse((): MirrorState => ({ _tag: "Absent" })));

export const showStorage = Effect.gen(function* () {
  const mirror = yield* mirrorState;
  if (mirror._tag === "Absent") return { destinations: [], selections: [] } satisfies StorageShown;
  if (mirror._tag === "Unavailable") return yield* Effect.fail(storeLocked);
  return yield* mirror.storage.show;
});

const admission = Effect.gen(function* () {
  const principal = yield* Principal;
  if (principal._tag === "Owner") return ownerAdmits;
  if (principal._tag === "Desktop") return yield* Effect.fail(grantDenied);
  const profiles = yield* Profiles;
  const profile = yield* profiles.find(principal.profile);
  if (Option.isNone(profile) || !profile.value.desktopControl) return yield* Effect.fail(grantDenied);
  const accounts = yield* Accounts;
  const admit: Admit<CatalogError> = (owners) =>
    Effect.gen(function* () {
      const grant = yield* profiles.grant(stdio(principal.profile));
      const held = yield* accounts.current;
      if (!owners.every((owner) => owner !== undefined && managesAccount(grant, held, owner))) return yield* Effect.fail(grantDenied);
    });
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
