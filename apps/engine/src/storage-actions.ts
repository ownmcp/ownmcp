import type { CatalogError } from "@ownmcp/contracts/errors";
import type { StorageShown } from "@ownmcp/contracts/storage";
import { Effect, Option } from "effect";
import { Mirror, type MirrorState } from "./daemon.ts";

const storeLocked: CatalogError = { _tag: "StoreLocked" };

const mirrorState = Effect.map(Effect.serviceOption(Mirror), Option.getOrElse((): MirrorState => ({ _tag: "Absent" })));

export const showStorage = Effect.gen(function* () {
  const mirror = yield* mirrorState;
  if (mirror._tag === "Absent") return { destinations: [], selections: [] } satisfies StorageShown;
  if (mirror._tag === "Unavailable") return yield* Effect.fail(storeLocked);
  return yield* mirror.storage.show;
});
