import { Effect, Schema } from "effect";
import type { Generation } from "../supervisor.ts";

const Attached = Schema.decodeUnknownEffect(Schema.Struct({ sessionId: Schema.String }));

const conditions = (offline: boolean) => ({ offline, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });

export const withoutNetwork = (browser: Generation, targetId: string) =>
  Effect.gen(function* () {
    const { sessionId } = yield* Effect.acquireRelease(Effect.flatMap(browser.call("Target.attachToTarget", { targetId, flatten: true }), Attached), ({ sessionId: attached }) =>
      Effect.ignore(browser.call("Target.detachFromTarget", { sessionId: attached })),
    );
    yield* browser.call("Network.enable", {}, sessionId);
    yield* Effect.acquireRelease(browser.call("Network.emulateNetworkConditions", conditions(true), sessionId), () => Effect.orDie(browser.call("Network.emulateNetworkConditions", conditions(false), sessionId)));
  });
