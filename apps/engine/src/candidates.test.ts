import { expect, test } from "bun:test";
import { Context, Effect, Exit, Layer, Scope } from "effect";
import { scratch } from "../test/harness.ts";
import { chromeEnrolment, enrolled, enrolledOpen, integration, openIntegration, sourceWith } from "../test/platform-engine.ts";
import { Candidates, layerCandidates } from "./candidates.ts";
import { AccountLease } from "./dispatch.ts";

const origin = "http://127.0.0.1:8787";

test("the lease knows a held account while a scope that holds it is open, and takes the integration of an enrolled account from its enrolment", async () => {
  const seen = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const candidates = yield* Layer.build(layerCandidates);
        const { hold } = Context.get(candidates, Candidates);
        const lease = Context.get(yield* Effect.provideContext(Layer.build(chromeEnrolment(scratch("candidates"), sourceWith([enrolledOpen("open-1")])).enrolment), candidates), AccountLease);
        const refusals = (account: string) => Effect.map(Effect.all([Effect.flip(lease.window(account, origin)), Effect.flip(lease.identify(account))]), (failures) => failures.map(({ _tag }): string => _tag));
        const before = yield* refusals("new");
        const scopes = [yield* Scope.make(), yield* Scope.make()] as const;
        for (const scope of scopes) yield* Scope.provide(hold({ account: "new", integration: openIntegration, bindings: [], folder: "new" }), scope);
        const held = yield* refusals("new");
        yield* Scope.close(scopes[0], Exit.void);
        const heldOnce = yield* refusals("new");
        yield* Scope.close(scopes[1], Exit.void);
        const after = yield* refusals("new");
        yield* hold({ ...enrolled("open-1"), integration, folder: "open-1" });
        return { before, held, heldOnce, after, enrolled: yield* refusals("open-1") };
      }),
    ),
  );
  const [unknown, known] = [
    ["SessionUnavailable", "SessionUnavailable"],
    ["NoSignIn", "NoSignIn"],
  ];
  expect(seen).toEqual({ before: unknown, held: known, heldOnce: known, after: unknown, enrolled: known });
});
