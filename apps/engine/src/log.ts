import { Context, Effect, Logger } from "effect";
import { withoutHome } from "./home-folder.ts";
import type { System } from "./system.ts";
import { oneLine } from "./terminal.ts";

export const lineLength = 5_000;

export const lineOf = (on: System, folders: ReadonlyArray<string>) => {
  const hidden = withoutHome(on, folders);
  return (line: string) => oneLine(hidden(line), lineLength);
};

export const connectionErrorBurst = 10;

export const engineErrorBurst = 30;

export const errorWindow = 5_000;

const LinesLeftOut = Context.Reference<number>("ownmcp/engine/LinesLeftOut", { defaultValue: () => 1 });

export const ConnectionLimit = Context.Reference<() => boolean>("ownmcp/engine/ConnectionLimit", { defaultValue: () => () => true });

const limiter = (burst: number, owner: string) =>
  Effect.gen(function* () {
    const scope = yield* Effect.scope;
    const run = Effect.runForkWith(yield* Effect.context<never>());
    let passed = 0;
    let left = 0;
    let open = false;
    const close = Effect.sync(() => {
      const count = left;
      open = false;
      passed = 0;
      left = 0;
      if (count > 0) run(Effect.provideService(Effect.logError(`Left out ${count} more warnings and errors of ${owner}.`), LinesLeftOut, count));
    });
    yield* Effect.addFinalizer(() => close);
    return (lines = 1) => {
      if (scope.state._tag === "Closed") return true;
      if (!open) run(Effect.forkIn(Effect.andThen(Effect.sleep(errorWindow), close), scope));
      open = true;
      if (passed === burst) left += lines;
      else passed += 1;
      return left === 0;
    };
  });

export const limitedEngine = <A, E, R>(engine: Effect.Effect<A, E, R>) =>
  Effect.scoped(
    Effect.gen(function* () {
      const loggers = yield* Logger.CurrentLoggers;
      const passes = yield* limiter(engineErrorBurst, "the engine");
      const limited = Logger.make((options) => {
        if (options.logLevel === "Info" || (options.fiber.getRef(ConnectionLimit)() && passes(options.fiber.getRef(LinesLeftOut)))) for (const logger of loggers) logger.log(options);
      });
      return yield* Effect.provideService(engine, Logger.CurrentLoggers, new Set([limited]));
    }),
  );

export const limitedConnection = <A, E, R>(connection: Effect.Effect<A, E, R>) =>
  Effect.scoped(Effect.flatMap(limiter(connectionErrorBurst, "this connection"), (passes) => Effect.provideService(connection, ConnectionLimit, passes)));
