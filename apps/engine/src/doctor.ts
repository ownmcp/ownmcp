import { Console, Effect } from "effect";
import { endpoint } from "./endpoint.ts";
import { connect } from "./transport.ts";
import { version } from "./version.ts";

export const doctor = Effect.gen(function* () {
  const target = endpoint();
  yield* Console.log(`version: ${version}`);
  yield* Console.log(`endpoint: ${target.path}`);
  const answering = yield* connect(target).pipe(
    Effect.map((duplex) => {
      if (duplex === "absent") return "not answering";
      duplex.destroy();
      return "answering";
    }),
    Effect.catch((error) => Effect.succeed(`refused, ${error._tag}`)),
  );
  yield* Console.log(`engine: ${answering}`);
  return answering === "answering";
});
