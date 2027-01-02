import fs from "node:fs";
import path from "node:path";
import { type LocalClient, type Operation, qualifiedBuilds, type QualifiedOperation, type Signal, type System, unknownFilesystem } from "@ownmcp.dev/actions/clients";
import { qualifiedOperations } from "@ownmcp.dev/actions/qualified";
import type { CatalogError } from "@ownmcp.dev/contracts/errors";
import { classOf } from "@ownmcp.dev/core/log";
import { Cause, Duration, Effect, Exit, Layer, Option, Scope, SynchronizedRef } from "effect";
import { stdioBeside } from "../status.ts";
import { system } from "../system.ts";
import { currentUserSid } from "../windows/pipe.ts";
import { bundleIn } from "./bundle.ts";
import { ClientConfigurator, type Configurator, makeConfigurator, type Settings } from "./configurator.ts";
import { isExecutable, placesOf } from "./detect.ts";
import { refused } from "./installation.ts";
import { openJournal } from "./journal.ts";
import { type Surroundings, surroundingsOf } from "./places.ts";
import { answersItself, writerIn } from "./programs.ts";
import { type Reach, Reached, silentAmong } from "./reach.ts";

const linuxFilesystems: { readonly [magic: number]: string } = { 0xef53: "ext4", 0x01021994: "tmpfs", 0x9123683e: "btrfs", 0x58465342: "xfs", 0x794c7630: "overlayfs" };

export const filesystemOf = (on: System, directory: string) => (on === "linux" ? (linuxFilesystems[fs.statfsSync(directory).type] ?? unknownFilesystem) : unknownFilesystem);

const versionWait = Duration.seconds(5);

const targetOf = (on: System, place: string) => {
  try {
    const info = fs.statSync(place);
    return info.isFile() && isExecutable(on, info.mode) ? fs.realpathSync(place) : undefined;
  } catch {
    return undefined;
  }
};

const programAt = (place: string, { behind = [] }: { readonly behind?: ReadonlyArray<string> }) => behind.map((file) => path.join(path.dirname(place), file)).find((file) => fs.existsSync(file)) ?? place;

export const copiesOf = (on: System, surroundings: Surroundings, client: LocalClient, reach: Reach) =>
  Effect.gen(function* () {
    const signals: ReadonlyArray<Signal> = client.systems[on].signals;
    const programs = signals.flatMap((signal) => (signal.kind === "executable" || signal.kind === "loginPath" ? [{ signal, places: placesOf(on, surroundings, signal) }] : []));
    const silent = yield* silentAmong(reach, programs.flatMap(({ places }) => places));
    const copies = new Map<string, string>();
    for (const { signal, places } of programs) {
      for (const place of places) {
        const target = silent.has(place) ? undefined : targetOf(on, place);
        if (target === undefined) continue;
        if (!copies.has(target)) copies.set(target, programAt(place, signal.kind === "loginPath" ? signal : {}));
        break;
      }
    }
    return [...copies.values()];
  });

const answerLimit = 64 * 1024;

const answerOf = (program: string, args: ReadonlyArray<string>) =>
  Effect.tryPromise((signal) => new Response(Bun.spawn([program, ...args], { stdin: "ignore", stdout: "pipe", stderr: "ignore", windowsHide: true, maxBuffer: answerLimit, killSignal: "SIGKILL", signal }).stdout).text());

export type Builds = ReadonlyArray<Option.Option<string>>;

export const buildsOf =
  (on: System, surroundings: Surroundings, reach: Reach) =>
  (client: LocalClient): Effect.Effect<Builds> => {
    const { version } = client;
    if (version === undefined) return Effect.succeed([]);
    return Effect.flatMap(
      copiesOf(on, surroundings, client, reach),
      Effect.forEach(
        (program) =>
          answerOf(program, version.args).pipe(
            Effect.timeout(versionWait),
            Effect.map((output) => Option.fromUndefinedOr(version.build.exec(output)?.[1])),
            Effect.orElseSucceed(() => Option.none()),
          ),
        { concurrency: "unbounded" },
      ),
    );
  };

const isRelease = /^\d+\.\d+\.\d+/u;

const reaches = (build: string, passed: ReadonlyArray<string>) => isRelease.test(build) && passed.some((from) => Bun.semver.order(build, from) >= 0);

export const qualifiedBy =
  (qualified: ReadonlyArray<QualifiedOperation>, on: System, builds: (client: LocalClient) => Effect.Effect<Builds>): Settings["qualifies"] =>
  (client: LocalClient, operation: Operation, destination: string) => {
    const place = operation === "vendorWrite" ? {} : { filesystem: filesystemOf(on, path.dirname(destination)) };
    const passed = qualifiedBuilds(qualified, { client: client.id, system: on, ...place, route: "localStdio", scope: "personal", operation });
    if (passed.length === 0) return Effect.succeed(false);
    return Effect.map(builds(client), (found) => found.length > 0 && found.every(Option.exists((build) => reaches(build, passed))));
  };

export const unsupportedBy =
  (builds: (client: LocalClient) => Effect.Effect<Builds>): Settings["unsupported"] =>
  (client) => {
    const { unsupported } = client;
    if (unsupported === undefined) return Effect.succeed(undefined);
    return Effect.map(builds(client), (found) => (found.every(Option.exists((build) => Bun.semver.order(build, unsupported.through) <= 0)) ? found.flatMap(Option.toArray)[0] : undefined));
  };

export const osUserOf = (on: System) => (on === "win32" ? currentUserSid() : `uid:${process.getuid?.() ?? -1}`);

export const journalIn = (directory: string) => path.join(directory, "clients.sqlite");

const openIn = (directory: string, own: Effect.Effect<string, CatalogError>) =>
  Effect.gen(function* () {
    const installation = yield* own;
    const osUser = osUserOf(system);
    const journal = yield* openJournal(journalIn(directory), osUser);
    const surroundings = surroundingsOf(system, process.env);
    const reach = yield* Reached;
    const lifetime = yield* Effect.scope;
    const builds = buildsOf(system, surroundings, reach);
    const configurator = makeConfigurator({
      journal,
      system,
      surroundings,
      osUser,
      installation,
      command: stdioBeside(process.execPath),
      unsupported: unsupportedBy(builds),
      qualifies: qualifiedBy(qualifiedOperations, system, builds),
      write: writerIn((client) => copiesOf(system, surroundings, client, reach), process.env, reach),
      answers: answersItself,
      bundle: bundleIn(directory),
      reach,
      later: (work) => Effect.asVoid(Effect.forkIn(work, lifetime)),
    });
    yield* configurator.reconcile;
    return configurator;
  });

export const layerClientConfigurator = (directory: string, own: Effect.Effect<string, CatalogError>) =>
  Layer.effect(ClientConfigurator)(
    Effect.gen(function* () {
      const lifetime = yield* Effect.scope;
      const held = yield* SynchronizedRef.make(Option.none<Configurator>());
      const attempt = Effect.gen(function* () {
        const scope = yield* Scope.fork(lifetime);
        return yield* openIn(directory, own).pipe(
          Scope.provide(scope),
          Effect.onExit((exit) => (Exit.isFailure(exit) ? Scope.close(scope, exit) : Effect.void)),
        );
      });
      const configurator = SynchronizedRef.modifyEffect(held, (present) => Effect.map(Option.isSome(present) ? Effect.succeed(present.value) : attempt, (opened) => [opened, Option.some(opened)] as const));
      yield* Effect.catchCause(configurator, (cause) => (Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.logWarning(`client configurator unavailable: ${classOf(Cause.squash(cause))}`)));
      return Effect.catchDefect(configurator, () => Effect.fail(refused));
    }),
  );
