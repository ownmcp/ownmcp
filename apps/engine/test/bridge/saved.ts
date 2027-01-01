import { existsSync } from "node:fs";
import path from "node:path";
import type { StateFormats } from "@ownmcp.dev/bridge-sdk/state-format";
import { RecipeVersion } from "@ownmcp.dev/format/registry";
import { makeCaptures } from "@ownmcp.dev/mirror/capture";
import { Carrier } from "@ownmcp.dev/mirror/carrier";
import { Credentials, keyFor, unavailable } from "@ownmcp.dev/mirror/credential";
import { makeHandles } from "@ownmcp.dev/mirror/lifetime";
import { mirrorMigrations } from "@ownmcp.dev/mirror/mirror";
import { volumeGrowth } from "@ownmcp.dev/mirror/storage-authority";
import { open } from "@ownmcp.dev/mirror/store";
import { Unicode } from "@ownmcp.dev/mirror/unicode";
import { type Duration, Effect, Exit, Layer, Scope } from "effect";
import { Reactivity } from "effect/reactivity";
import type { SqlClient } from "effect/sql";
import { TestClock } from "effect/testing";
import { accountFilesOver, deletionsAt } from "../../src/account-erasers.ts";
import { unreadRegistry } from "../../src/accounts.ts";
import { type SavedSession, savedKeeper } from "../../src/bridge/session-store.ts";
import { Bridges, bridgeStops } from "../../src/bridge/stops.ts";
import { type MirrorServices, openFence, stores } from "../../src/daemon.ts";
import { makeFiles } from "../../src/files/store.ts";
import { mirrorLayout } from "../../src/mirror-layout.ts";
import { fileCredentials, marker, markerId, nativeCarrier, servicesAt, unicode } from "../mirror-start.ts";

type Native = Carrier["Service"];

export const generation = "g1";

export const twoFormats: StateFormats = { reads: [1, 2], writes: 2, migrations: [{ from: 1, to: 2 }] };

export const threeFormats: StateFormats = { reads: [1, 2, 3], writes: 3, migrations: [{ from: 1, to: 2 }, { from: 2, to: 3 }] };

export const carrierWith = (around: <A>(text: string, run: () => A) => A): Native => {
  const texts = new Map<unknown, string>();
  const ran = <A>(statement: unknown, run: () => A) => around(texts.get(statement) ?? "", run);
  return {
    ...nativeCarrier,
    prepare: (connection, text) => {
      const statement = nativeCarrier.prepare(connection, text);
      texts.set(statement, text);
      return statement;
    },
    run: (statement, params) => ran(statement, () => nativeCarrier.run(statement, params)),
    all: (statement, params) => ran(statement, () => nativeCarrier.all(statement, params)),
    values: (statement, params) => ran(statement, () => nativeCarrier.values(statement, params)),
  };
};

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export const keysOf = (values: Readonly<Record<string, string>>) => new Map(Object.entries(values).map(([name, value]) => [name, encoder.encode(value)]));

type Row = { readonly kind: "format" | "site" | "folder" | "key"; readonly name: string; readonly value: number | string | Uint8Array };

const longest = 1_000;

const shown = (value: Row["value"]) => (value instanceof Uint8Array ? (value.length > longest ? value.length : decoder.decode(value)) : value);

export type Session = { readonly format?: number; readonly site?: string; readonly folder?: string; readonly keys: Readonly<Record<string, number | string>> };

const sessionIn = (rows: ReadonlyArray<Row>): Session => ({
  ...Object.fromEntries(rows.filter(({ kind }) => kind === "format" || kind === "site").map(({ kind, value }) => [kind, value])),
  keys: Object.fromEntries(rows.filter(({ kind }) => kind === "key").map(({ name, value }) => [name, shown(value)])),
});

const planted = (sql: SqlClient.SqlClient, { format, site = "", folder = "", keys }: Session) =>
  sql.withTransaction(
    Effect.gen(function* () {
      const put = (kind: Row["kind"], name: string, value: Row["value"]) => sql`INSERT OR REPLACE INTO bridge_session (kind, name, value) VALUES (${kind}, ${name}, ${value})`;
      yield* sql`DELETE FROM bridge_session`;
      if (format !== undefined) yield* put("format", "", format);
      yield* put("site", "", site);
      yield* put("folder", "", folder);
      for (const [name, value] of Object.entries(keys)) yield* put("key", name, typeof value === "number" ? new Uint8Array(value).fill(7) : encoder.encode(value));
    }),
  );

export const inFile = <A>(root: string, account: string, use: (sql: SqlClient.SqlClient) => Effect.Effect<A, unknown>) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const key = yield* keyFor({ purpose: "mirror", account, generation }, "retained");
        return yield* use(yield* open({ path: mirrorLayout(root).fileOf(account, generation), key, identity: account, generation: "retained", migrations: mirrorMigrations }));
      }),
    ).pipe(Effect.provide(servicesAt(root))),
  );

const sessionRows = (sql: SqlClient.SqlClient) => Effect.map(sql<Row>`SELECT kind, name, value FROM bridge_session ORDER BY kind, name`, sessionIn);

export const sessionInFile = (root: string, account: string) => inFile(root, account, sessionRows);

export type SavedOptions = { readonly accounts?: ReadonlyArray<string>; readonly carrier?: Native; readonly isClockHeld?: boolean };

export const savedAt = async (root: string, { accounts = ["a"], carrier = nativeCarrier, isClockHeld = false }: SavedOptions = {}) => {
  const scope = Scope.makeUnsafe();
  const layout = mirrorLayout(root);
  let isLocked = false;
  const base = fileCredentials(root);
  const locked = unavailable("ItemLocked");
  const credentials = Credentials.of({
    ...base,
    lookup: (ref) => Effect.suspend(() => (isLocked && ref.purpose === "mirror" ? Effect.succeed(locked) : base.lookup(ref))),
    keyring: Effect.suspend(() => (isLocked ? Effect.succeed(locked) : base.keyring)),
  });
  const services = Layer.mergeAll(Layer.succeed(Carrier)(carrier), Layer.succeed(Credentials)(credentials), Layer.succeed(Unicode)(unicode), Reactivity.layer);
  const clock: Layer.Layer<never> = isClockHeld ? TestClock.layer() : Layer.empty;
  const context = await Effect.runPromise(Scope.provide(Layer.build(Layer.merge(services, clock)), scope));
  const run = <A, E>(effect: Effect.Effect<A, E, MirrorServices | Scope.Scope>) => Effect.runPromise(Effect.provideContext(Scope.provide(effect, scope), context));
  const { fence, growth, handles } = await run(
    Effect.gen(function* () {
      if (!existsSync(layout.fence)) yield* stores.created.fence(layout.fence);
      for (const account of accounts) {
        const file = layout.fileOf(account, generation);
        if (!existsSync(file)) yield* stores.created.mirror(account, generation)(file);
      }
      const fence = yield* openFence(root, "retained");
      const growth = yield* volumeGrowth([root]);
      const handles = yield* makeHandles({ fence, accounts: accounts.map((account) => [account, generation] as const), acquire: stores.mirror(layout.fileOf, growth) });
      return { fence, growth, handles };
    }),
  );
  const inStore = <A>(account: string, use: (sql: SqlClient.SqlClient) => Effect.Effect<A, unknown>) => run(handles.borrow(account, ({ sql }) => use(sql)));
  const deletions = (integration = "chat") =>
    run(
      Effect.gen(function* () {
        const captures = yield* makeCaptures({ directory: layout.captures, fence, growth });
        const files = accountFilesOver(yield* makeFiles({ media: layout.media, fence, growth, stateOf: () => Effect.succeed("unknown") }), fence);
        const made = yield* deletionsAt(root).pipe(Effect.provideService(Bridges, bridgeStops([{ id: "chat", version: RecipeVersion.make("1.0.0") }])));
        const known = Effect.succeed(accounts.map((account, at) => ({ account, integration, number: at + 1, placement: "device", held: undefined })));
        return made(handles, fence, yield* Effect.context<MirrorServices>(), { known, apply: unreadRegistry.apply }, captures, files);
      }),
    );
  return {
    run,
    handles,
    keeperOf: (account: string, options: Partial<Pick<SavedSession, "site" | "folder" | "formats">> = {}) => savedKeeper({ borrow: handles.borrow, account, folder: account, formats: twoFormats, ...options }),
    sessionOf: (account: string) => inStore(account, sessionRows),
    plant: (account: string, session: Session) => inStore(account, (sql) => planted(sql, { folder: account, ...session })),
    say: (account: string) => run(handles.borrow(account, ({ mirror }) => mirror.put(marker(account)))),
    messageOf: (account: string) => run(handles.borrow(account, ({ mirror }) => Effect.map(mirror.get("message", markerId(account)), (row) => row?.body))),
    lock: (next = true) => void (isLocked = next),
    deletions,
    pass: (time: Duration.Input) => run(TestClock.adjust(time)),
    close: () => Effect.runPromise(Scope.close(scope, Exit.void)),
  };
};

export type Saved = Awaited<ReturnType<typeof savedAt>>;

export const childProgram = path.join(import.meta.dir, "saved-child.ts");

export const disconnectProgram = path.join(import.meta.dir, "disconnect-child.ts");
