import { expect, test } from "bun:test";
import { firstConnection } from "@ownmcp.dev/core/account";
import { Deferred, Effect, Fiber, Option } from "effect";
import { fixtureRecipe, integration } from "../test/platform-engine.ts";
import type { Registered } from "./accounts.ts";
import { signInOrigin } from "./sign-in-finding.ts";
import { watchingAt } from "./witness.ts";

const active = { ...firstConnection, _tag: "Active" } as const;

test("a sign-out whose request ends while it is stored still ends the browser", async () => {
  const ended = await Effect.runPromise(
    Effect.gen(function* () {
      let rests = 0;
      const reached = yield* Deferred.make<void>();
      const stored = yield* Deferred.make<void>();
      const row: Registered = { account: "a", integration, number: 1, placement: "device", held: active };
      const registry = { known: Effect.succeed([row]), apply: () => Effect.as(Effect.andThen(Deferred.succeed(reached, undefined), Deferred.await(stored)), { _tag: "Moved", account: { ...active, signedOut: true } } as const) };
      const { witness } = watchingAt(signInOrigin(fixtureRecipe), fixtureRecipe, { of: () => Option.some(fixtureRecipe) }, registry, "a", Effect.sync(() => void (rests += 1)));
      if (witness === undefined) throw new Error("The origin of the sign-in has no witness.");
      const request = yield* Effect.forkChild(Effect.flatMap(witness, (seen) => seen("signedOut")));
      yield* Deferred.await(reached);
      const leaving = yield* Effect.forkChild(Fiber.interrupt(request), { startImmediately: true });
      yield* Deferred.succeed(stored, undefined);
      yield* Fiber.join(leaving);
      return rests;
    }),
  );
  expect(ended).toBe(1);
});
