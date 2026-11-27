import { type Front, serveConnection } from "@ownmcp/front/server";
import { Effect, Fiber } from "effect";
import { type Endpoint, endpoint } from "./endpoint.ts";
import { type Duplex, type Session, openSession } from "./session.ts";
import type { Toolbox } from "./tools.ts";
import { listen } from "./transport.ts";
import { version } from "./version.ts";

const shutdownGrace = 5_000;

const log = (line: string) => {
  process.stderr.write(`${new Date().toISOString()} ${line}\n`);
};

const report = (error: Error) => log(error.message);

const signals = ["SIGTERM", "SIGINT"] as const;

const terminated = Effect.callback<string>((resume) => {
  const stops = signals.map((signal) => [signal, () => resume(Effect.succeed(signal))] as const);
  for (const [signal, stop] of stops) process.once(signal, stop);
  return Effect.sync(() => {
    for (const [signal, stop] of stops) process.off(signal, stop);
  });
});

export const daemon = (toolbox: Effect.Effect<Toolbox>, grace: number, target: Endpoint = endpoint()) =>
  Effect.scoped(
    Effect.gen(function* () {
      const { catalog, dispatcher } = yield* toolbox;
      const front: Front = { identity: { name: "ownmcp", version }, catalog, dispatcher, onError: report };
      const sessions = new Map<Session, Fiber.Fiber<void>>();
      const accept = (duplex: Duplex) => {
        const session = openSession(duplex, grace);
        const fiber = Effect.runFork(serveConnection(front, session.streams));
        sessions.set(session, fiber);
        fiber.addObserver(() => sessions.delete(session));
      };
      yield* Effect.acquireRelease(listen(target, accept, report), (listener) => Effect.sync(listener.close));
      log(`listening on ${target.path}`);
      log(`stopping on ${yield* terminated}`);
      for (const session of sessions.keys()) session.endInput();
      yield* Fiber.awaitAll([...sessions.values()]).pipe(Effect.timeoutOption(shutdownGrace));
      yield* Fiber.interruptAll([...sessions.values()]);
    }),
  );
