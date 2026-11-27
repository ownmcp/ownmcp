import { Console, Effect, Schema } from "effect";
import { endpoint } from "./endpoint.ts";
import { EndpointAbsent, EngineNotAnswering } from "./errors.ts";
import { dial } from "./transport.ts";
import { version } from "./version.ts";

export const doctor = Effect.gen(function* () {
  const target = yield* endpoint;
  yield* Console.log(`version: ${version}`);
  yield* Console.log(`endpoint: ${target.path}`);
  const answering = yield* dial(target).pipe(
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
