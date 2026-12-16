import { mkdirSync } from "node:fs";
import path from "node:path";
import { actions } from "@ownmcp/actions/registry";
import { type Journal, makeJournal } from "@ownmcp/core/journal";
import { Carrier } from "@ownmcp/mirror/carrier";
import { type CredentialRef, Credentials, unavailable } from "@ownmcp/mirror/credential";
import { Unicode } from "@ownmcp/mirror/unicode";
import { type Duration, Effect, Fiber, Layer, Logger } from "effect";
import { Reactivity } from "effect/reactivity";
import { type MirrorPlace, storesFor } from "../src/daemon.ts";
import { fencedDaemon } from "../src/engine.ts";
import { type Endpoint, pipeOf, socketIn } from "../src/endpoint.ts";
import { journalFile, layerPlatform } from "../src/platform.ts";
import { callerOver } from "../src/rpc.ts";
import { SessionTransport } from "../src/session.ts";
import { ShellControl, SupervisorChannel, supervisorChannelOver } from "../src/supervised.ts";
import { makeToolbox } from "../src/tools.ts";
import { connect, Transport } from "../src/transport.ts";
import { currentUserSid } from "../src/windows/pipe.ts";
import { fileCredentials, nativeCarrier, servicesAt, unicode } from "./mirror-start.ts";

export const fixtureStores = storesFor("linux");

export type Connection = Parameters<Carrier["Service"]["close"]>[0];

export interface FixtureOptions {
  readonly platform?: string;
  readonly credentials?: Credentials["Service"];
  readonly unavailable?: (ref: CredentialRef) => boolean;
  readonly journalLookup?: Effect.Effect<void>;
  readonly afterOpen?: (file: string, connection: Connection) => void;
  readonly unicode?: Layer.Layer<Unicode, unknown>;
}

export const platformAt = (root: string, options: FixtureOptions = {}) => {
  const opens = new Map<string, number>();
  let keyCreations = 0;
  let keyLookups = 0;
  const opened = (file: string, connection: Connection) => {
    opens.set(file, (opens.get(file) ?? 0) + 1);
    options.afterOpen?.(file, connection);
    return connection;
  };
  const carrier: Carrier["Service"] = {
    ...nativeCarrier,
    openExisting: (file, key) => opened(file, nativeCarrier.openExisting(file, key)),
    create: (file, key) => opened(file, nativeCarrier.create(file, key)),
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
