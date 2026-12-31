import { describe, expect, test } from "bun:test";
import { migrationPath } from "@ownmcp.dev/bridge-sdk/state-format";
import { Effect, Queue, Result } from "effect";
import { chatBridge } from "../../../../fixtures/chat/bridge.ts";
import { startService } from "../../../../fixtures/chat/service.ts";
import { engineWith } from "./harness.ts";

describe("the second format of the invented session", () => {
  const encoder = new TextEncoder();
  const first = new Map([["session", encoder.encode('{"token":"token-1","who":"person-1"}')], ["renewal", new Uint8Array([1])]]);

  test("opens a session of the first one after its step, with its mark", async () => {
    const { state, capabilities } = chatBridge;
    if (state === undefined) throw new Error("the invented bridge has migrations");
    const path = Result.getOrThrow(migrationPath(capabilities.state, 1));
    const next = path.reduce((held, step) => state.migrate(step, held), first as ReadonlyMap<string, Uint8Array>);
    expect({ path, opens: [first, next, new Map<string, Uint8Array>()].map((held) => state.opens(held)), keys: [...next.keys()] }).toEqual({ path: [{ from: 1, to: 2 }], opens: [false, true, false], keys: ["session", "renewal"] });
    const seen = await Effect.runPromise(
      Effect.gen(function* () {
        const service = yield* startService({ token: "token-1" });
        const engine = yield* engineWith({ bridge: chatBridge, account: "account-1", route: "linked", reach: service.reach, session: next });
        expect(yield* engine.connect).toBeUndefined();
        return yield* Queue.take(engine.events);
      }).pipe(Effect.scoped),
    );
    expect(seen).toEqual({ json: { _tag: "Health", state: "ready" } });
  });

  test("refuses to change keys without a session", () => {
    expect(() => chatBridge.state?.migrate({ from: 1, to: 2 }, new Map())).toThrow();
  });
});
