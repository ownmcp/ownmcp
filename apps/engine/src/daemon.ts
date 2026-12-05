import { type ActionServices, RunningWrites, writesSettled } from "@ownmcp/actions/registry";
import { defaultProfile } from "@ownmcp/contracts/profile";
import { type Front, openConnection, refuseConnection } from "@ownmcp/front/server";
import { readPreface } from "@ownmcp/protocol/interface";
import { Deferred, Effect, Exit, Fiber, FiberSet, Option, Scope, Stream, SubscriptionRef } from "effect";
import { type Endpoint, endpoint } from "./endpoint.ts";
import { Principal, Profiles } from "./profiles.ts";
import { RpcSurface } from "./rpc.ts";
import { type Duplex, SessionTransport } from "./session.ts";
import type { Toolbox } from "./tools.ts";
import { SupervisorChannel } from "./supervised.ts";
import { Transport } from "./transport.ts";
import { version } from "./version.ts";

const shutdownGrace = "5 seconds";

const signals = ["SIGTERM", "SIGINT"] as const;

const terminated = Effect.callback<string>((resume) => {
  const stops = signals.map((signal) => [signal, () => resume(Effect.succeed(signal))] as const);
  for (const [signal, stop] of stops) process.once(signal, stop);
  return Effect.sync(() => {
    for (const [signal, stop] of stops) process.off(signal, stop);
  });
});

export const daemon = (toolbox: Effect.Effect<Toolbox>, target?: Endpoint) =>
  Effect.scoped(
    Effect.gen(function* () {
      const where = target ?? (yield* endpoint);
      const { catalog, dispatcher, desktopControl } = yield* toolbox;
      const profiles = yield* Profiles;
      const sessions = yield* SessionTransport;
      const transport = yield* Transport;
      const log = Effect.runForkWith(yield* Effect.context<never>());
      const report = (error: Error) => void log(Effect.logError(error.message));
      const front: Front = { identity: { name: "ownmcp", version }, catalog, dispatcher, onError: report };
      const stopping = yield* Deferred.make<void>();

      const visibleTo = (profile: string) =>
        Stream.zipLatest(catalog.tools, profiles.changes(profile)).pipe(
          Stream.map(([tools, { desktopControl: on }]) => (on ? tools : new Map([...tools].filter(([name]) => !desktopControl(name))))),
        );

      const allowed = (profile: string) => (name: string) =>
        desktopControl(name) ? Effect.map(profiles.find(profile), Option.exists((held) => held.desktopControl)) : Effect.succeed(true);

      const frontOf = (profile: string): Front => ({
        ...front,
        catalog: { ...catalog, tools: visibleTo(profile) },
        dispatcher: { dispatch: (call) => Effect.provideService(dispatcher.dispatch(call), Principal, Option.some(profile)) },
        onClient: (name) => profiles.used(profile, name),
        visible: allowed(profile),
      });

      const serveMcp = (duplex: Duplex, selected: string | undefined) =>
        Effect.gen(function* () {
          const session = yield* sessions.open(duplex);
          yield* Effect.forkScoped(Effect.andThen(Deferred.await(stopping), session.endInput));
          const profile = selected ?? defaultProfile;
          const served = Option.isSome(yield* profiles.find(profile))
            ? Effect.flatMap(openConnection(frontOf(profile), session.streams), (connection) => connection.ended)
            : refuseConnection(session.streams, `No client profile is named ${profile} on this device.`);
          yield* Effect.scoped(Effect.onInterrupt(served, () => session.forceEnd));
        });

      const serveRpcUntilStop = (duplex: Duplex) =>
        Effect.gen(function* () {
          const rpc = yield* Effect.forkDetach((yield* RpcSurface)(duplex));
          yield* Effect.ensuring(
            Effect.raceFirst(Fiber.await(rpc), Effect.andThen(Deferred.await(stopping), Fiber.interrupt(rpc))),
            Effect.andThen(Effect.forkDetach(Fiber.interrupt(rpc)), Effect.sync(duplex.destroy)),
          );
        });

      const serve = (duplex: Duplex) =>
        Effect.scoped(
          Effect.gen(function* () {
            if (yield* Deferred.isDone(stopping)) return duplex.destroy();
            const routed = yield* Effect.raceFirst(Effect.option(readPreface(duplex.readable)), Effect.as(Deferred.await(stopping), Option.none()));
            if (Option.isNone(routed)) return duplex.destroy();
            const { route, profile, readable } = routed.value;
            if (route === "mcp") return yield* serveMcp({ ...duplex, readable }, profile);
            yield* serveRpcUntilStop({ ...duplex, readable });
          }),
        );

      const listening = yield* Scope.fork(yield* Effect.scope);
      const admitted = yield* FiberSet.make<void>();
      const run = yield* FiberSet.runtime(admitted)<ActionServices>();
      yield* Scope.provide(transport.listen(where, (duplex) => void run(serve(duplex)), report), listening);
      yield* Effect.logInfo(`listening on ${where.path}`);
      const supervisor = yield* SupervisorChannel;
      yield* supervisor.announce(where.path);
      yield* Effect.logInfo(`stopping on ${yield* Effect.raceFirst(terminated, Effect.as(supervisor.ended, "the end of stdin"))}`);
      yield* Scope.close(listening, Exit.void);
      yield* Deferred.succeed(stopping, undefined);
      yield* Effect.timeoutOption(Effect.andThen(FiberSet.awaitEmpty(admitted), writesSettled), shutdownGrace);
      const abandoned = yield* SubscriptionRef.get(yield* RunningWrites);
      if (abandoned > 0) yield* Effect.logWarning(`writes still running at the stop: ${abandoned}`);
    }),
  );
