import fs from "node:fs";
import path from "node:path";
import type { CatalogError } from "@ownmcp.dev/contracts/errors";
import { InstallationId } from "@ownmcp.dev/contracts/profile";
import { fullOf } from "@ownmcp.dev/mirror/storage-authority";
import { Effect, Option, Schema, SynchronizedRef } from "effect";

const alphabet = "abcdefghijklmnopqrstuvwxyz234567";

export const freshInstallation = () => Array.from(crypto.getRandomValues(new Uint8Array(26)), (byte) => alphabet.charAt(byte & 31)).join("");

const isInstallation = Schema.is(InstallationId);

export const installationFile = (directory: string) => path.join(directory, "installation");

export const refused: CatalogError = { _tag: "StoreRefused" };

const unreadable: CatalogError = { _tag: "StoreRefused", reason: "installation_unreadable" };

export const recordName = "the record of connected assistants";

export const refusalOf = (directory: string, cause: unknown): CatalogError => fullOf(recordName, directory, cause) ?? refused;

export const installationIn = (directory: string): Effect.Effect<string, CatalogError> =>
  Effect.try({
    try: () => {
      fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
      const file = installationFile(directory);
      if (!fs.existsSync(file)) {
        const staged = `${file}.${crypto.randomUUID()}`;
        try {
          const descriptor = fs.openSync(staged, "wx", 0o600);
          try {
            fs.writeSync(descriptor, `${freshInstallation()}\n`);
            fs.fsyncSync(descriptor);
          } finally {
            fs.closeSync(descriptor);
          }
          fs.linkSync(staged, file);
        } catch (error) {
          if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
        } finally {
          fs.rmSync(staged, { force: true });
        }
      }
      return file;
    },
    catch: (cause) => refusalOf(directory, cause),
  }).pipe(
    Effect.flatMap((file) => Effect.try({ try: () => fs.readFileSync(file, "utf8").trim(), catch: () => unreadable })),
    Effect.filterOrFail(isInstallation, () => unreadable),
  );

export const heldInstallation = (directory: string): Effect.Effect<Effect.Effect<string, CatalogError>> =>
  Effect.map(SynchronizedRef.make(Option.none<string>()), (held) =>
    SynchronizedRef.modifyEffect(held, (present) => Effect.map(Option.isSome(present) ? Effect.succeed(present.value) : installationIn(directory), (id) => [id, Option.some(id)] as const)),
  );
