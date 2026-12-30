import { closeSync, fsyncSync, lstatSync, openSync } from "node:fs";
import { syncedDirectory } from "@ownmcp.dev/mirror/store";
import { Effect } from "effect";
import type { SqlClient } from "effect/sql";
import type { MirrorPlace } from "../../daemon.ts";
import { registrationsMarker } from "../../mirror-layout.ts";
import type { Opener } from "../../platform.ts";
import { readMemory } from "./rows.ts";

export type IssuerPlace = Pick<MirrorPlace, "installation" | "stores">;

export const isExpected = (installation: string) => {
  try {
    return lstatSync(registrationsMarker(installation), { throwIfNoEntry: false }) !== undefined;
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

export const registrationsOpener = ({ installation, stores }: IssuerPlace): Opener<SqlClient.SqlClient> => ({
  name: "the registrations",
  key: stores.keys.registrations,
  store: "registrations",
  create: stores.created.registrations,
  renew: stores.renewed.registrations,
  open: stores.registrations,
  ready: (sql) =>
    Effect.gen(function* () {
      yield* readMemory(sql);
      if (!isExpected(installation)) yield* marked(installation);
      return sql;
    }),
});
