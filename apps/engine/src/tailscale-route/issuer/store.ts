import { closeSync, fsyncSync, lstatSync, openSync } from "node:fs";
import { StoreRefused, syncedDirectory } from "@ownmcp/mirror/store";
import { Effect, Option } from "effect";
import type { BuiltServices, MirrorPlace } from "../../daemon.ts";
import { registrationsFile, registrationsMarker } from "../../mirror-layout.ts";

export type IssuerPlace = Pick<MirrorPlace, "installation" | "stores">;

const isThere = (file: string) => {
  try {
    return lstatSync(file, { throwIfNoEntry: false }) !== undefined;
  } catch {
    return true;
  }
};

const marked = (installation: string) =>
  Effect.try(() => {
    const marker = openSync(registrationsMarker(installation), "a", 0o600);
    try {
      fsyncSync(marker);
    } finally {
      closeSync(marker);
    }
    syncedDirectory(installation);
  });

export const openedStore = ({ installation, stores }: IssuerPlace, services: BuiltServices, provisioning: boolean) =>
  Effect.gen(function* () {
    const file = registrationsFile(installation);
    const [hasDatabase, isExpected] = [isThere(file), isThere(registrationsMarker(installation))];
    if (!hasDatabase && isExpected) return yield* new StoreRefused({ reason: "StoreMissing", detail: "the file of the registrations is missing" });
    if (!hasDatabase && !provisioning) return Option.none();
    const context = yield* services;
    if (!hasDatabase) yield* Effect.provideContext(stores.created.registrations(file), context);
    const sql = yield* Effect.provideContext(stores.registrations(file, "retained"), context);
    if (!isExpected) yield* marked(installation);
    return Option.some(sql);
  });
