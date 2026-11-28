import { describe, expect, test } from "bun:test";
import type { CatalogError } from "@ownmcp/contracts/errors";
import { Effect, Stream } from "effect";
import { type Answer, readings } from "./setting.ts";

const answers = (results: readonly (Answer | CatalogError)[]) => {
  let calls = 0;
  const read = Effect.suspend(() => {
    const result = results[calls++];
    if (result === undefined) return Effect.die("no more answers");
    return "_tag" in result ? Effect.fail(result) : Effect.succeed(result);
  });
  return { read, calls: () => calls };
};

const seen = (phases: readonly string[], results: readonly (Answer | CatalogError)[]) => {
  const engine = answers(results);
  return Effect.runPromise(Stream.runCollect(readings(Stream.fromIterable(phases), engine.read))).then((collected) => ({ readings: [...collected], reads: engine.calls() }));
};

describe("the Start at login setting in Settings", () => {
  test("waits while the engine starts and reads the setting once it is ready", async () => {
    expect(await seen(["starting", "running"], [{ autostart: false, version: "0.1.0" }])).toEqual({ readings: [{ answer: { autostart: false, version: "0.1.0" } }], reads: 1 });
  });

  test("reads the setting again after every restart of the engine", async () => {
    const phases = ["starting", "running", "restarting", "starting", "running"];
    expect(await seen(phases, [{ autostart: false, version: "0.1.0" }, { autostart: true, version: "0.1.0" }])).toEqual({
      readings: [{ answer: { autostart: false, version: "0.1.0" } }, { answer: { autostart: true, version: "0.1.0" } }],
      reads: 2,
    });
  });

  test("shows the catalog's message for a read that failed while the engine was ready", async () => {
    expect(await seen(["running"], [{ _tag: "OutcomeUnknown" }])).toEqual({ readings: [{ failure: "No readable reply arrived, so the outcome of the call is unknown." }], reads: 1 });
  });
});
