import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { Effect, Layer, Result, type Schema } from "effect";
import { layerNoAccounts, layerNoPlatform } from "../test/admission-seams.ts";
import { scratch } from "../test/harness.ts";
import { actionTools } from "./actions.ts";
import { actingAs, layerProfiles, Principal, Profiles, stdio } from "./profiles.ts";
import { ShellControl } from "./supervised.ts";

const store = () => {
  const file = path.join(scratch("admission"), "profiles.json");
  fs.writeFileSync(file, JSON.stringify({ profiles: [{ id: "default", desktopControl: true }, { id: "work", desktopControl: true }] }));
  return file;
};

const outcome = <A, E extends { readonly _tag: string }>(result: Result.Result<A, E>) => Result.match(result, { onFailure: (error): A | string => error._tag, onSuccess: (value): A | string => value });

const run = <A, E>(program: Effect.Effect<A, E>) => Effect.runPromise(Effect.provide(program, layerProfiles(store()).pipe(Layer.provide(layerNoAccounts))));

describe("platform admission", () => {
  test("local management actions keep running for a profile whose grant covers no account", async () => {
    const shell = { present: true, autostart: Effect.succeed(false), setAutostart: (enabled: boolean) => Effect.succeed(enabled), updates: Effect.succeed(true), setUpdates: Effect.succeed, registry: Effect.never, refreshRegistry: Effect.never, need: () => Effect.void, busy: () => Effect.void, arrived: () => Effect.void, openFolder: () => Effect.never };
    const tools = await Effect.runPromise(Effect.provide(actionTools, layerNoPlatform));
    const local = (name: string) => {
      const tool = tools.find((held) => held.definition.name === name);
      if (tool === undefined) throw new Error(`No local tool is named ${name}.`);
      return tool;
    };
    const seen = await run(
      Effect.gen(function* () {
        const grant = yield* (yield* Profiles).grant(stdio("default"));
        const answer = (name: string, input: Schema.Json) =>
          Effect.map(Effect.result(Effect.map(local(name).run(input), ({ value }) => value).pipe(Effect.provideService(Principal, actingAs("default")), Effect.provideService(ShellControl, shell))), outcome);
        return { closed: grant.selection.kind === "namedAccounts" && grant.entries.length === 0, set: yield* answer("ownmcp_settings_set", { autostart: true }), show: yield* answer("ownmcp_settings_show", {}) };
      }),
    );
    expect(seen).toEqual({ closed: true, set: { autostart: true, updates: true }, show: { autostart: false, updates: true } });
  });
});
