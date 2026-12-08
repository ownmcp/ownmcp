import { Effect, Layer } from "effect";
import { Reactivity } from "effect/reactivity";
import { layerInstalled } from "../carrier.ts";
import { open } from "../store.ts";

const [file = ""] = Bun.argv.slice(2);

const outcome = await Effect.runPromise(
  Effect.scoped(open({ path: file, key: new Uint8Array(32).fill(1), identity: "account-a", generation: "fresh", migrations: {} })).pipe(
    Effect.provide(Layer.merge(layerInstalled, Reactivity.layer)),
    Effect.match({ onFailure: (error) => ({ ...error, _tag: error._tag }), onSuccess: () => ({ _tag: "Opened" }) }),
  ),
);

process.stdout.write(`${JSON.stringify(outcome)}\n`);
