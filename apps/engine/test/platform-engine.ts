import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { actions } from "@ownmcp/actions/registry";
import { type Journal, makeJournal } from "@ownmcp/core/journal";
import { Carrier } from "@ownmcp/mirror/carrier";
import { type CredentialRef, Credentials, unavailable } from "@ownmcp/mirror/credential";
import type { Observation } from "@ownmcp/mirror/mirror";
import { Unicode } from "@ownmcp/mirror/unicode";
import { type Duration, Effect, Fiber, Layer, Logger } from "effect";
import { Reactivity } from "effect/reactivity";
import { mirrorLayout, type MirrorPlace, storesFor } from "../src/daemon.ts";
import { fencedDaemon } from "../src/engine.ts";
import { type Endpoint, pipeOf, socketIn } from "../src/endpoint.ts";
import { journalFile, layerPlatform } from "../src/platform.ts";
import { callerOver } from "../src/rpc.ts";
import { SessionTransport } from "../src/session.ts";
import { ShellControl, SupervisorChannel, supervisorChannelOver } from "../src/supervised.ts";
import { makeToolbox } from "../src/tools.ts";
import { connect, Transport } from "../src/transport.ts";
import { currentUserSid } from "../src/windows/pipe.ts";
import { fileCredentials, keyFile, nativeCarrier, servicesAt, unicode } from "./mirror-start.ts";

export const fixtureStores = storesFor("linux");

export type Connection = Parameters<Carrier["Service"]["close"]>[0];

type Statement = Parameters<Carrier["Service"]["all"]>[0];

export type CommitFailure = "before" | "after";

export interface FixtureOptions {
  readonly platform?: string;
  readonly credentials?: Credentials["Service"];
  readonly unavailable?: (ref: CredentialRef) => boolean;
  readonly journalLookup?: Effect.Effect<void>;
  readonly afterOpen?: (file: string, connection: Connection) => void;
  readonly unicode?: Layer.Layer<Unicode, unknown>;
  readonly commit?: (file: string) => CommitFailure | undefined;
  readonly executed?: (file: string, statement: string) => void;
}

export const cacheRow = (id: string, body: string, fenceEpoch: number, kind = "message"): Observation => ({
  kind,
  id,
  scope: kind,
  retention: { class: "cache", maxAgeMs: 3_600_000 },
  readAt: Date.now(),
  attribution: { author: null },
  body,
  revision: 1,
  fenceEpoch,
});

export const platformAt = (root: string, options: FixtureOptions = {}) => {
  const opens = new Map<string, number>();
  let keyCreations = 0;
  let keyLookups = 0;
  const files = new Map<Connection, string>();
  const statements = new Map<Statement, { readonly file: string; readonly text: string }>();
  const opened = (file: string, connection: Connection) => {
    opens.set(file, (opens.get(file) ?? 0) + 1);
    files.set(connection, file);
    options.afterOpen?.(file, connection);
    return connection;
  };
  const executed = <A>(statement: Statement, run: () => A) => {
    const known = statements.get(statement);
    if (known === undefined) return run();
    options.executed?.(known.file, known.text);
    const failure = known.text === "COMMIT" ? options.commit?.(known.file) : undefined;
    if (failure === "before") throw new Error("The fixture carrier failed before the COMMIT ran.");
    const result = run();
    if (failure === "after") throw new Error("The fixture carrier lost the result of the COMMIT.");
    return result;
  };
  const carrier: Carrier["Service"] = {
    ...nativeCarrier,
    openExisting: (file, key) => opened(file, nativeCarrier.openExisting(file, key)),
    create: (file, key) => opened(file, nativeCarrier.create(file, key)),
    prepare: (connection, text) => {
      const statement = nativeCarrier.prepare(connection, text);
      const file = files.get(connection);
      if (file !== undefined) statements.set(statement, { file, text });
      return statement;
    },
    run: (statement, params) => executed(statement, () => nativeCarrier.run(statement, params)),
    all: (statement, params) => executed(statement, () => nativeCarrier.all(statement, params)),
    values: (statement, params) => executed(statement, () => nativeCarrier.values(statement, params)),
  };
  const base = options.credentials ?? fileCredentials(root);
  const refused = (ref: CredentialRef) => options.unavailable?.(ref) === true;
  const credentials = Credentials.of({
    ...base,
    lookup: (ref) =>
      Effect.andThen(
        ref.purpose === "journal" && ref.account === "dispatch" ? (options.journalLookup ?? Effect.void) : Effect.void,
        Effect.suspend(() => {
          keyLookups++;
          return refused(ref) ? Effect.succeed(unavailable("Denied")) : base.lookup(ref);
        }),
      ),
    create: (ref, key) =>
      Effect.suspend(() => {
        keyCreations++;
        return refused(ref) ? Effect.succeed(unavailable("Denied")) : base.create(ref, key);
      }),
  });
  const journalServices = Layer.mergeAll(Layer.succeed(Carrier)(carrier), Layer.succeed(Credentials)(credentials), Reactivity.layer);
  const place: MirrorPlace = { installation: root, stores: storesFor(options.platform ?? "linux"), journalServices, services: Layer.merge(journalServices, options.unicode ?? Layer.succeed(Unicode)(unicode)) };
  return {
    place,
    platform: layerPlatform(place),
    opens: (file?: string) => (file === undefined ? [...opens.values()].reduce((total, count) => total + count, 0) : (opens.get(file) ?? 0)),
    keyCreations: () => keyCreations,
    keyLookups: () => keyLookups,
  };
};

export const storeRows = (root: string, account: string, statement: string) => {
  const connection = nativeCarrier.openExisting(mirrorLayout(root).fileOf(account, "g1"), new Uint8Array(readFileSync(keyFile(root, { purpose: "mirror", account, generation: "g1" }))));
  try {
    const prepared = nativeCarrier.prepare(connection, statement);
    try {
      return nativeCarrier.values(prepared);
    } finally {
      nativeCarrier.finalize(prepared);
    }
  } finally {
    nativeCarrier.close(connection);
  }
};

export const lockStore = (root: string, account: string) => {
  const connection = nativeCarrier.openExisting(mirrorLayout(root).fileOf(account, "g1"), new Uint8Array(readFileSync(keyFile(root, { purpose: "mirror", account, generation: "g1" }))));
  const statement = (text: string) => {
    const prepared = nativeCarrier.prepare(connection, text);
    try {
      nativeCarrier.run(prepared);
    } finally {
      nativeCarrier.finalize(prepared);
    }
  };
  statement("BEGIN IMMEDIATE");
  return () => {
    statement("ROLLBACK");
    nativeCarrier.close(connection);
  };
};

const child = path.join(import.meta.dir, "mirror-start-child.ts");

export const seedAccounts = async (root: string) => {
  const spawned = Bun.spawn([process.execPath, child, root, "seed"], { stdout: "pipe", stderr: "pipe" });
  const [stderr, code] = await Promise.all([new Response(spawned.stderr).text(), spawned.exited]);
  if (code !== 0) throw new Error(`The seed exited ${code}: ${stderr}`);
};

export const withJournal = <A, E>(root: string, generation: "fresh" | "retained", use: (journal: Journal) => Effect.Effect<A, E>) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        mkdirSync(path.dirname(journalFile(root)), { recursive: true });
        return yield* use(makeJournal(yield* fixtureStores.journal(journalFile(root), generation)));
      }),
    ).pipe(Effect.provide(servicesAt(root))),
  );

export const testEndpoint = (directory: string): Endpoint => (process.platform === "win32" ? pipeOf(`ownmcp-test-${crypto.randomUUID()}`, currentUserSid()) : socketIn(directory));

export const runDaemon = (place: MirrorPlace, target: Endpoint, wait?: Duration.Duration) => {
  const stdin = new TransformStream<Uint8Array, Uint8Array>();
  const logs: Array<string> = [];
  const announced = Promise.withResolvers<void>();
  const logger = Logger.layer([Logger.make(({ message }) => void logs.push(String(message)))]);
  const fiber = Effect.runFork(
    Effect.scoped(
      Effect.gen(function* () {
        const { channel, shell } = yield* supervisorChannelOver({ input: () => stdin.readable, output: async () => announced.resolve() });
        yield* fencedDaemon(makeToolbox({ tools: [], resources: [] }), place, { target, ...(wait === undefined ? {} : { wait }) }).pipe(Effect.provideService(SupervisorChannel, channel), Effect.provideService(ShellControl, shell));
      }),
    ).pipe(Effect.provide(Layer.mergeAll(Transport.layer, SessionTransport.native(1_000), logger))),
  );
  const exit = Effect.runPromise(Fiber.await(fiber));
  const stop = async () => {
    await stdin.writable.close();
    return exit;
  };
  return { logs, announced: announced.promise, exit, stop };
};

export const callAction = <Name extends "status show" | "storage show">(target: Endpoint, name: Name) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const duplex = yield* connect(target);
        if (duplex === "absent") return yield* Effect.die(new Error("The daemon does not listen."));
        const call = yield* callerOver(duplex, actions);
        return yield* call(name, {});
      }),
    ),
  );
