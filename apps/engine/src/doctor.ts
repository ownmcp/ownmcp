import { Console, Effect, Schema } from "effect";
import { type Endpoint, endpoint } from "./endpoint.ts";
import { EndpointAbsent, EndpointForeign, EndpointUnsafe, EngineNotAnswering } from "./errors.ts";
import { dial } from "./transport.ts";
import { version } from "./version.ts";

const isRefusal = Schema.is(Schema.Union([EndpointUnsafe, EndpointForeign]));

const reported = (state: string, error: Error & { readonly _tag: string }) => Effect.as(Effect.logWarning(error.message), `${state}, ${error._tag}`);

const dialed = (target: Endpoint) =>
  dial(target).pipe(
    Effect.map((duplex) => {
      duplex.destroy();
      return "answering";
    }),
    Effect.catchIf(Schema.is(EndpointAbsent), () => Effect.succeed("not answering")),
    Effect.catch((error) => reported("refused", error)),
  );

export const doctor = Effect.gen(function* () {
  yield* Console.log(`version: ${version}`);
  const answering = yield* endpoint.pipe(
    Effect.matchEffect({
      onFailure: (error) => reported(isRefusal(error) ? "refused" : "unknown", error),
      onSuccess: (target) => Effect.andThen(Console.log(`endpoint: ${target.path}`), dialed(target)),
    }),
  );
  yield* Console.log(`engine: ${answering}`);
  if (answering !== "answering") return yield* new EngineNotAnswering();
});
