import { describe, expect, test } from "bun:test";
import { newFenceToken } from "@ownmcp.dev/protocol/interface";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { makePairs } from "../control-link.ts";
import { stdio } from "../profiles.ts";
import { confirmed, confirmWithin, makeAuthority } from "./authority.ts";
import { stdioCarrier } from "./stdio-carrier.ts";

const codex = stdio("codex");

const commandLink = () => {
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  const leave = () => void writable.close().catch(() => undefined);
  return { leave, duplex: { readable, write: async () => undefined, destroy: leave } };
};

const settled = Effect.promise(async () => {
  for (let round = 0; round < 20; round += 1) await new Promise<void>((resolve) => setImmediate(resolve));
});

describe("a pause that still waits for a stored answer when the engine ends the connection", () => {
  test.each([
    ["names the assistant when the engine closes the control link itself", "engine", [codex]],
    ["names nobody when the command closes the control link", "command", []],
  ] as const)("%s", (_, closing, wanted) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const authority = makeAuthority(() => false);
        const pairs = makePairs();
        const token = newFenceToken();
        const { duplex, leave } = commandLink();
        const pausing = yield* Effect.scoped(
          Effect.gen(function* () {
            const paired = yield* pairs.data(token);
            yield* pairs.control(token, duplex, Effect.never);
            const carrier = yield* stdioCarrier(authority, codex, paired, { forceEnd: Effect.void });
            carrier.taken(authority.register(carrier, { account: "a", integration: "shop", kinds: new Set(["message"]) }), 900);
            return yield* Effect.forkDetach(confirmed(authority.change<void, never>(["a"], () => [{ _tag: "Paused", account: "a" }])(Effect.void)));
          }),
        );
        yield* settled;
        const early = pausing.pollUnsafe() !== undefined;
        yield* closing === "engine" ? pairs.close : Effect.sync(leave);
        yield* settled;
        yield* TestClock.adjust(confirmWithin);
        yield* settled;
        expect({ early, outcome: pausing.pollUnsafe() }).toMatchObject({ early: false, outcome: { _tag: "Success", value: { unconfirmed: [...wanted] } } });
      }).pipe(Effect.provide(TestClock.layer())),
    ));
});
