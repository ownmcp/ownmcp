import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Duration, Effect, PubSub, Schema } from "effect";
import { SetupFailed } from "./errors.ts";
import type { Generation } from "./supervisor.ts";

const manifest = JSON.stringify({ manifest_version: 3, name: "OwnMCP", version: "1", background: { service_worker: "worker.js" } });

const workerWithin = Duration.seconds(5);

const Loaded = Schema.Struct({ id: Schema.String });

const isTarget = Schema.is(Schema.Struct({ targetInfo: Schema.Struct({ url: Schema.String }) }));

const failed = (setup: string) => (cause: unknown) => new SetupFailed({ setup, detail: cause instanceof Error ? cause.message : String(cause) });

export const startExtension = (chrome: Pick<Generation, "call" | "events">, directory: string) =>
  Effect.gen(function* () {
    yield* Effect.try({
      try: () => {
        mkdirSync(directory, { recursive: true });
        writeFileSync(path.join(directory, "manifest.json"), manifest);
        writeFileSync(path.join(directory, "worker.js"), "");
      },
      catch: failed("the files of the extension"),
    });
    const events = yield* chrome.events;
    yield* chrome.call("Target.setDiscoverTargets", { discover: true, filter: [{}] });
    const { id } = yield* Effect.flatMap(chrome.call("Extensions.loadUnpacked", { path: directory }), Schema.decodeUnknownEffect(Loaded));
    const started = Effect.gen(function* () {
      for (;;) {
        const { method, params } = yield* PubSub.take(events);
        if (method === "Target.targetCreated" && isTarget(params) && params.targetInfo.url.startsWith(`chrome-extension://${id}/`)) return;
      }
    });
    yield* Effect.timeoutOrElse(started, { duration: workerWithin, orElse: () => Effect.fail(new SetupFailed({ setup: "the worker of the extension", detail: "no start within 5 s" })) });
  }).pipe(
    Effect.scoped,
    Effect.catchTag("SchemaError", (failure) => Effect.fail(failed("the id of the extension")(failure))),
  );
