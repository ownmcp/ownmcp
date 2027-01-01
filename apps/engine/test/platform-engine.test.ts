import { afterEach, expect, test } from "bun:test";
import { Cause, Effect } from "effect";
import { SqlError } from "effect/sql";
import { scratch } from "./harness.ts";
import { platformAt, runDaemon, testEndpoint } from "./platform-engine.ts";

const stops: Array<() => Promise<unknown>> = [];

afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
});

const failure = new SqlError.SqlError({ reason: new SqlError.UnknownError({ cause: new Error("no such table: registration"), message: "Failed to execute statement" }) });

test.each([
  ["beside its message", Effect.logWarning("The store stays closed.", Cause.fail(failure)), "The store stays closed."],
  ["as its only content", Effect.logError(Cause.die(failure)), ""],
  ["as an error", Effect.logError(failure), ""],
])("a log line of an engine under test shows the cause that it has %s, down to the words of the database", async (_, line, start) => {
  const logged = Promise.withResolvers<void>();
  const daemon = runDaemon(platformAt(scratch("log-cause")).place, testEndpoint(scratch("log-cause-endpoint")), undefined, undefined, undefined, undefined, undefined, () => Effect.andThen(Effect.andThen(line, Effect.sync(logged.resolve)), Effect.never));
  stops.push(daemon.stop);
  await logged.promise;
  expect(daemon.logs.filter((shown) => shown.startsWith(start) && shown.includes("no such table: registration"))).toHaveLength(1);
});

test("an engine under test that breaks before it listens says why instead of leaving its test waiting", async () => {
  const target = testEndpoint(scratch("taken-endpoint"));
  const first = runDaemon(platformAt(scratch("taken-first")).place, target);
  stops.push(first.stop);
  await first.announced;
  await expect(runDaemon(platformAt(scratch("taken-second")).place, target).announced).rejects.toThrow(/^The daemon ended before it listened: .*EngineAlreadyRunning/su);
});
