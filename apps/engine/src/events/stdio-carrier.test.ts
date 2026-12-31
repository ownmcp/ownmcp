import { describe, expect, test } from "bun:test";
import { newFenceToken } from "@ownmcp.dev/protocol/interface";
import { Effect, Exit, Fiber, Scope } from "effect";
import { TestClock } from "effect/testing";
import { makePairs, pairingWindow } from "../control-link.ts";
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

const undo = (authority: ReturnType<typeof makeAuthority>) => confirmed(authority.change<void, never>("every", () => [{ _tag: "AssistantEnded", principal: codex, connections: true }])(Effect.void));

describe("the end of an open connection whose control link has not come yet", () => {
  test.each([
    ["names the assistant at once while the undo waits for it, and in each later undo until the link can no longer come", "waiting", { first: [codex], second: [codex], later: [] }],
    ["names the assistant when it comes in the moment after the undo was saved", "saved", { first: [codex], second: [codex], later: [] }],
    ["names nobody when no undo waited for it", "before", { first: [], second: [], later: [] }],
  ] as const)("%s", (_, end, wanted) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const authority = makeAuthority(() => false);
        const connected = yield* Scope.make();
        const paired = yield* Scope.provide(makePairs().data(newFenceToken()), connected);
        yield* Scope.provide(stdioCarrier(authority, codex, paired, { forceEnd: Effect.void }), connected);
        if (end === "before") yield* Scope.close(connected, Exit.void);
        const undoing = yield* Effect.forkDetach(undo(authority), { startImmediately: true });
        if (end === "waiting") yield* settled;
        yield* Scope.close(connected, Exit.void);
        const first = (yield* Fiber.join(undoing)).unconfirmed;
        const second = (yield* undo(authority)).unconfirmed;
        yield* TestClock.adjust(pairingWindow);
        yield* settled;
        return { first, second, later: (yield* undo(authority)).unconfirmed };
      }).pipe(Effect.provide(TestClock.layer())),
    ).then((seen) => expect(seen).toEqual(wanted)),
  );
});
