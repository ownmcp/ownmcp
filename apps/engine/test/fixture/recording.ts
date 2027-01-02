import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Effect, Option, Schedule, Schema } from "effect";
import type { Generation } from "../../../../packages/browser/supervisor.ts";
import { makeCaptures } from "../../../../packages/mirror/capture.ts";
import { openFence } from "../../../../packages/mirror/test/lifetime-support.ts";
import { fixedGrowth } from "../../../../packages/mirror/test/support.ts";

export const temporary = (prefix: string) => mkdtempSync(path.join(process.platform === "win32" ? tmpdir() : "/tmp", prefix));

export const capturesAt = (root: string) =>
  Effect.gen(function* () {
    const fence = yield* openFence(root, "fresh");
    const growth = yield* fixedGrowth([root], 2 ** 40);
    const captures = yield* makeCaptures({ directory: path.join(root, "capture"), fence, growth });
    yield* captures.recover;
    return captures;
  });

const Targets = Schema.decodeUnknownEffect(Schema.Struct({ targetInfos: Schema.Array(Schema.Struct({ targetId: Schema.String, type: Schema.String })) }));
const Evaluated = Schema.decodeUnknownEffect(Schema.Struct({ result: Schema.Struct({ value: Schema.optionalKey(Schema.Unknown) }), exceptionDetails: Schema.optionalKey(Schema.Unknown) }));
const Attached = Schema.decodeUnknownEffect(Schema.Struct({ sessionId: Schema.String }));

export const signedInAs = (person: string) => `fetch("/session", { method: "POST", body: JSON.stringify({ account: "${person}" }) }).then(({ status }) => status)`;

export const inPageOf = (window: Generation | undefined, expression: string) =>
  Effect.gen(function* () {
    if (window === undefined) return yield* Effect.die(new Error("No window opened."));
    const { targetInfos } = yield* Effect.flatMap(window.call("Target.getTargets", {}), Targets);
    const page = targetInfos.find(({ type }) => type === "page");
    if (page === undefined) return yield* Effect.die(new Error("The window shows no page."));
    const { sessionId } = yield* Effect.flatMap(window.call("Target.attachToTarget", { targetId: page.targetId, flatten: true }), Attached);
    const evaluated = (asked: string) => Effect.flatMap(window.call("Runtime.evaluate", { expression: asked, awaitPromise: true, returnByValue: true }, sessionId), Evaluated);
    const isLoaded = Effect.map(Effect.option(evaluated(`location.protocol.startsWith("http") && document.readyState === "complete"`)), (answer) => Option.isSome(answer) && answer.value.result.value === true);
    yield* Effect.repeat(isLoaded, { until: (loaded) => loaded, schedule: Schedule.spaced("50 millis") }).pipe(Effect.timeout("30 seconds"));
    const { exceptionDetails } = yield* evaluated(expression);
    if (exceptionDetails !== undefined) return yield* Effect.die(new Error("The person could not act in the window."));
  });

export const closesWindow = (window: Generation | undefined) =>
  Effect.gen(function* () {
    if (window === undefined) return yield* Effect.die(new Error("No window opened."));
    yield* Effect.ignore(window.call("Browser.close", {}));
    yield* Effect.exit(window.ended);
  });
