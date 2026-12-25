import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { alias } from "@ownmcp/actions/clients";
import type { CatalogError } from "@ownmcp/contracts/errors";
import { actions, wholeWrite } from "@ownmcp/actions/registry";
import { Database } from "bun:sqlite";
import { Effect, Layer, Logger, Option, Result } from "effect";
import { RpcClient, RpcServer } from "effect/rpc";
import { layerNoPlatform } from "../../test/admission-seams.ts";
import { privateOnWindows } from "../../test/configurator-fixture.ts";
import { scratch } from "../../test/harness.ts";
import { layerActionsFor } from "../actions.ts";
import { showSetup } from "../client-setup.ts";
import { type ActionCaller, actingAs, layerProfiles, owner } from "../profiles.ts";
import { system } from "../system.ts";
import { ClientConfigurator } from "./configurator.ts";
import { installationIn } from "./installation.ts";
import { openJournal } from "./journal.ts";
import { journalIn, layerClientConfigurator, osUserOf } from "./layer.ts";

const dataIn = (label: string) => {
  const directory = scratch(label);
  privateOnWindows(directory);
  return directory;
};

const startIn = async (directory: string) => {
  const logs: string[] = [];
  const logger = Logger.layer([Logger.make(({ message }) => void logs.push(String(message)))]);
  const configurator = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        return yield* Effect.option(yield* ClientConfigurator);
      }).pipe(Effect.provide(layerClientConfigurator(directory, installationIn(directory)))),
    ).pipe(Effect.provide(logger)),
  );
  return { available: Option.isSome(configurator), logs };
};

describe("the configurator at engine start", () => {
  test("settles the claim that a stopped connect left in the journal, before any request", async () => {
    const directory = dataIn("layer-reconcile");
    const file = path.join(directory, "home", "config.toml");
    const planned = { osUser: osUserOf(system), scope: "personal", path: file, alias, kind: "connect", program: "codex-cli", installation: "a".repeat(26), fingerprint: "none", target: "ownmcp", receipt: undefined } as const;
    const claims = () => Effect.runPromise(Effect.scoped(Effect.flatMap(openJournal(journalIn(directory), planned.osUser), (journal) => journal.open)));
    await Effect.runPromise(Effect.scoped(Effect.flatMap(openJournal(journalIn(directory), planned.osUser), (journal) => journal.claim(planned))));
    const before = await claims();
    const started = await startIn(directory);
    expect({ before: before.length, started, after: (await claims()).length, home: fs.existsSync(path.dirname(file)) }).toEqual({ before: 1, started: { available: true, logs: [] }, after: 0, home: false });
  });

  test.each<readonly [string, (file: string) => void, string]>([
    ["is a directory", (file) => fs.mkdirSync(file), "StoreRefused"],
    ["is no database", (file) => fs.writeFileSync(file, "not a database, only text that fills the header of the file"), "StoreRefused"],
    [
      "has the tables of another version",
      (file) => {
        const db = new Database(file, { create: true });
        db.exec("CREATE TABLE operation (id TEXT PRIMARY KEY)");
        db.close();
      },
      "SQLiteError",
    ],
  ])("starts without a configurator and logs one warning when the journal %s", async (_, plant, reason) => {
    const directory = dataIn("layer-refused");
    plant(journalIn(directory));
    expect(await startIn(directory)).toEqual({ available: false, logs: [`client configurator unavailable: ${reason}`] });
  });

  test("a slow opening goes on after a read of the setup has answered unknown, and the next request uses it with no lock on the journal", async () => {
    const directory = dataIn("layer-slow");
    const slow = Promise.withResolvers<void>();
    let openings = 0;
    const own = Effect.suspend(() => (openings++ === 0 ? Effect.fail<CatalogError>({ _tag: "StoreRefused" }) : Effect.andThen(Effect.promise(() => slow.promise), installationIn(directory))));
    const seen = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const { clients } = yield* showSetup;
          slow.resolve();
          const next = yield* Effect.option(yield* ClientConfigurator);
          const db = new Database(journalIn(directory));
          db.exec("BEGIN IMMEDIATE");
          db.exec("ROLLBACK");
          db.close();
          return { read: [...new Set(clients.map(({ registration }) => registration.state))], next: Option.isSome(next), openings };
        }).pipe(Effect.provide(Layer.merge(layerClientConfigurator(directory, own), layerProfiles(path.join(directory, "profiles.json")).pipe(Layer.provide(layerNoPlatform))))),
      ),
    );
    expect(seen).toEqual({ read: ["unknown"], next: true, openings: 2 });
  });
});

const connected = Effect.gen(function* () {
  const onRequest = yield* wholeWrite(actions);
  const { client, write } = yield* RpcClient.makeNoSerialization(actions, { onFromClient: ({ message }): Effect.Effect<void> => server.write(0, message, { onRequest }) });
  const server = yield* RpcServer.makeNoSerialization(actions, { onFromServer: write });
  return client;
});

const requestsAs = (principal: ActionCaller) => {
  const file = path.join(scratch("configurator-profiles"), "profiles.json");
  fs.writeFileSync(file, JSON.stringify({ profiles: [{ id: "default", desktopControl: true }] }));
  const tagOf = <A, E extends { readonly _tag: string }>(result: Result.Result<A, E>) => Result.match(result, { onFailure: (error) => error._tag, onSuccess: () => "answered" });
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const client = yield* connected;
        return [tagOf(yield* Effect.result(client["client connect"]({ client: "codex-cli" }))), tagOf(yield* Effect.result(client["client undo"]({ client: "codex-cli" })))];
      }),
    ).pipe(Effect.provide(Layer.mergeAll(layerActionsFor(principal), layerProfiles(file)).pipe(Layer.provide(layerNoPlatform)))),
  );
};

describe("client connect and client undo without a configurator", () => {
  test("answer the owner with StoreRefused on a connect, end the access on an undo, and answer a profile with GrantDenied", async () => {
    expect(await Promise.all([requestsAs(owner), requestsAs(actingAs("default"))])).toEqual([
      ["StoreRefused", "answered"],
      ["GrantDenied", "GrantDenied"],
    ]);
  });
});
