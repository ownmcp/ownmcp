import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { RedactedJson } from "@ownmcp.dev/core/redact";
import { dataFile, libraryFile } from "@ownmcp.dev/icu/build";
import { Carrier, carrierAt } from "@ownmcp.dev/mirror/carrier";
import { type CredentialRef, Credentials, found, keyFor, layerFor, missing, ready, removal } from "@ownmcp.dev/mirror/credential";
import type { Fence } from "@ownmcp.dev/mirror/fence";
import { makeMirror, mirrorMigrations, type Observation } from "@ownmcp.dev/mirror/mirror";
import { open } from "@ownmcp.dev/mirror/store";
import { Unicode, unicodeAt } from "@ownmcp.dev/mirror/unicode";
import { Effect, Layer } from "effect";
import { Reactivity } from "effect/reactivity";
import { SqlClient } from "effect/sql";
import { type MirrorPlace, stores } from "../src/daemon.ts";
import { mirrorLayout } from "../src/mirror-layout.ts";

type Native = Carrier["Service"];

const addon = process.env["OWNMCP_TEST_ADDON"] ?? path.join(import.meta.dir, "..", "..", "..", "packages", "sqlcipher", "build", `${process.platform}-${process.arch}`, "sqlcipher.node");

export const nativeCarrier = Effect.runSync(carrierAt(addon));

export const unicode = Effect.runSync(unicodeAt({ library: libraryFile(), data: dataFile() }));

export const keyFile = (root: string, ref: CredentialRef) => path.join(root, "keys", `${ref.purpose}-${ref.account}-${ref.generation}.key`);

export const hasKey = (root: string, account: string, generation: string) => existsSync(keyFile(root, { purpose: "mirror", account, generation }));

export const fileCredentials = (root: string, hold: Effect.Effect<void> = Effect.void) =>
  Credentials.of({
    lookup: (ref) => Effect.sync(() => (existsSync(keyFile(root, ref)) ? found(new Uint8Array(readFileSync(keyFile(root, ref)))) : missing)),
    create: (ref, key) =>
      Effect.sync(() => {
        mkdirSync(path.dirname(keyFile(root, ref)), { recursive: true });
        writeFileSync(keyFile(root, ref), key, { flag: "wx", mode: 0o600 });
        return found(key);
      }),
    remove: (ref) =>
      Effect.andThen(
        hold,
        Effect.sync(() => {
          if (!existsSync(keyFile(root, ref))) return missing;
          rmSync(keyFile(root, ref));
          return removal;
        }),
      ),
    keyring: Effect.succeed(ready),
  });

export const countedCarrier = () => {
  let live = 0;
  const carrier: Native = {
    ...nativeCarrier,
    openExisting: (file, key) => {
      const connection = nativeCarrier.openExisting(file, key);
      live++;
      return connection;
    },
    create: (file, key) => {
      const connection = nativeCarrier.create(file, key);
      live++;
      return connection;
    },
    close: (connection) => {
      nativeCarrier.close(connection);
      live--;
    },
  };
  return { carrier, live: () => live };
};

export const journalServicesAt = (root: string, carrier: Native = nativeCarrier, hold: Effect.Effect<void> = Effect.void) =>
  Layer.mergeAll(Layer.succeed(Carrier)(carrier), Layer.succeed(Credentials)(fileCredentials(root, hold)), Reactivity.layer);

const waited: { readonly [key: string]: string } = { for: "load" };

export const loaded = waited as RedactedJson;

export const recordedSite = "site.example";

export const servicesAt = (root: string, carrier: Native = nativeCarrier, hold: Effect.Effect<void> = Effect.void) => Layer.merge(journalServicesAt(root, carrier, hold), Layer.succeed(Unicode)(unicode));

export const systemServices = Layer.mergeAll(Layer.succeed(Carrier)(nativeCarrier), layerFor(), Layer.succeed(Unicode)(unicode), Reactivity.layer);

export const placeAt = (root: string, options: { readonly carrier?: Native; readonly hold?: Effect.Effect<void> } = {}): MirrorPlace => ({
  installation: root,
  stores,
  journalServices: journalServicesAt(root, options.carrier, options.hold),
  unicode: Layer.succeed(Unicode)(unicode),
});

const seedScope = { recipe: "seed", origin: "https://seed.example", selector: "/id", probe: "the probe of the seed" };

export const joined = (fence: Fence, account: string, folder = account) =>
  Effect.gen(function* () {
    const attempt = Bun.randomUUIDv7();
    yield* fence.proposed(attempt, account, "g1");
    yield* fence.claimed(attempt, { scope: seedScope, sameId: [], subject: account, bindings: [] }, []);
    yield* fence.finished(attempt);
    if (folder === account) return;
    const next = Bun.randomUUIDv7();
    yield* fence.proposed(next, folder, "g1");
    yield* fence.rejoined(next, account, 1, seedScope);
    const removal = yield* fence.finished(next);
    const row = removal === undefined ? undefined : yield* fence.removable(removal.folder);
    if (row !== undefined) yield* fence.removed(row);
  });

export const migrationCopy = (root: string, account: string) => `${mirrorLayout(root).fileOf(account, "g1")}.migration`;

export const markerId = (account: string) => `marker-${account}`;

export const markerBody = (account: string) => `start marker ${account} zebra`;

export const marker = (account: string): Observation => ({
  kind: "message",
  id: markerId(account),
  scope: "granted",
  retention: { class: "log" },
  readAt: Date.now(),
  attribution: { author: null },
  body: markerBody(account),
  revision: 1,
});

export const markerIn = (root: string, account: string, generation: string) =>
  Effect.scoped(
    Effect.gen(function* () {
      const key = yield* keyFor({ purpose: "mirror", account, generation }, "retained");
      const sql = yield* open({ path: mirrorLayout(root).fileOf(account, generation), key, identity: account, generation: "retained", migrations: mirrorMigrations });
      const mirror = yield* makeMirror().pipe(Effect.provideService(SqlClient.SqlClient, sql));
      return (yield* mirror.get("message", markerId(account)))?.body;
    }),
  );

export const storedMarker = (root: string, account: string, generation: string) => markerIn(root, account, generation).pipe(Effect.provide(servicesAt(root)));
