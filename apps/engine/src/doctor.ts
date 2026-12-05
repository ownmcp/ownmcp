import { Console, Effect, Schema } from "effect";
import { endpoint } from "./endpoint.ts";
import { EndpointAbsent, EngineNotAnswering } from "./errors.ts";
import { dial } from "./transport.ts";
import { version } from "./version.ts";

export const doctor = Effect.gen(function* () {
  yield* Console.log(`version: ${version}`);
  const answering = yield* endpoint.pipe(
    Effect.tap((target) => Console.log(`endpoint: ${target.path}`)),
    Effect.flatMap(dial),
    Effect.map((duplex) => {
      duplex.destroy();
      return "answering";
    }),
    Effect.catchIf(Schema.is(EndpointAbsent), () => Effect.succeed("not answering")),
    Effect.catch((error) => Effect.as(Effect.logWarning(error.message), `refused, ${error._tag}`)),
  );
  yield* Console.log(`engine: ${answering}`);
  if (answering !== "answering") return yield* new EngineNotAnswering();
});
