import { Effect, Schema } from "effect";
import { EventAuthority } from "../src/events/authority.ts";
import { productToolbox } from "../src/product.ts";
import { engineTool } from "../src/tools.ts";
import { integration } from "./platform-engine.ts";

export const withStoredEvents = Effect.gen(function* () {
  const authority = yield* EventAuthority;
  const made = yield* productToolbox;
  yield* made.add(
    engineTool(
      { name: "stored_event", description: "Reads a stored event.", input: Schema.Struct({ account: Schema.String, length: Schema.optionalKey(Schema.Number) }), output: Schema.Struct({ event: Schema.String }), annotations: { readOnlyHint: true } },
      ({ account, length = 0 }) => authority.reading({ account, integration, kinds: new Set(["feed"]) })(Effect.succeed({ event: `news of ${account}`.padEnd(length, ".") })),
    ),
  );
  return made;
});
