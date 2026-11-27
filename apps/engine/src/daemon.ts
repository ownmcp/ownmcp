import { type Front, openConnection } from "@ownmcp/front/server";
import { Deferred, Effect, Exit, FiberSet, Scope } from "effect";
import { type Endpoint, endpoint } from "./endpoint.ts";
import { type Duplex, SessionTransport } from "./session.ts";
import type { Toolbox } from "./tools.ts";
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
      const { catalog, dispatcher } = yield* toolbox;
      const sessions = yield* SessionTransport;
      const transport = yield* Transport;
      const log = Effect.runForkWith(yield* Effect.context<never>());
      const report = (error: Error) => void log(Effect.logError(error.message));
      const front: Front = { identity: { name: "ownmcp", version }, catalog, dispatcher, onError: report };
      const stopping = yield* Deferred.make<void>();

      const serve = (duplex: Duplex) =>
        Effect.scoped(
          Effect.gen(function* () {
            if (yield* Deferred.isDone(stopping)) return duplex.destroy();
            const session = yield* sessions.open(duplex);
            yield* Effect.forkScoped(Effect.andThen(Deferred.await(stopping), session.endInput));
            yield* Effect.scoped(Effect.onInterrupt(Effect.flatMap(openConnection(front, session.streams), (connection) => connection.ended), () => session.forceEnd));
          }),
        );

      const listening = yield* Scope.fork(yield* Effect.scope);
      const admitted = yield* FiberSet.make<void>();
      const run = yield* FiberSet.runtime(admitted)();
      yield* Scope.provide(transport.listen(where, (duplex) => void run(serve(duplex)), report), listening);
      yield* Effect.logInfo(`listening on ${where.path}`);
      yield* Effect.logInfo(`stopping on ${yield* terminated}`);
      yield* Scope.close(listening, Exit.void);
      yield* Deferred.succeed(stopping, undefined);
      yield* Effect.timeoutOption(FiberSet.awaitEmpty(admitted), shutdownGrace);
    }),
  );
