import type { CatalogError } from "@ownmcp/contracts/errors";
import type { ReclaimReceipt, StorageReclaim, StorageShown } from "@ownmcp/contracts/storage";
import { grantDenied } from "@ownmcp/core/grant";
import { Effect, Option } from "effect";
import { Mirror, type MirrorState } from "./daemon.ts";
import { Principal } from "./profiles.ts";

const storeLocked: CatalogError = { _tag: "StoreLocked" };

const mirrorState = Effect.map(Effect.serviceOption(Mirror), Option.getOrElse((): MirrorState => ({ _tag: "Absent" })));

export const showStorage = Effect.gen(function* () {
  const mirror = yield* mirrorState;
  if (mirror._tag === "Absent") return { destinations: [], selections: [] } satisfies StorageShown;
  if (mirror._tag === "Unavailable") return yield* Effect.fail(storeLocked);
  return yield* mirror.storage.show;
});

const authorized = Effect.gen(function* () {
  if ((yield* Principal)._tag !== "Owner") return yield* Effect.fail(grantDenied);
});

export const reclaimStorage = ({ selections }: StorageReclaim) =>
  Effect.gen(function* () {
    yield* authorized;
    const mirror = yield* mirrorState;
    if (mirror._tag === "Absent") {
      return { completed: [], remaining: [], skipped: selections.map((id) => ({ id, reason: "Unknown" as const })), capacity: { destination: null, available: { unknown: "notReported" as const } } } satisfies ReclaimReceipt;
    }
    if (mirror._tag === "Unavailable") return yield* Effect.fail(storeLocked);
    return yield* mirror.storage.reclaim(selections);
  });
