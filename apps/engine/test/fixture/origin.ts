import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { composed, field } from "./harness.ts";

describe("the origin rules of a signed-in account through its Chrome", () => {
  test("a write that Chrome repeats on its own, after a 421, after a lost reply or after both, sends no more requests than it reserved, applies once, and is never reported as rejected", async () => {
    const seen = await composed({}, async ({ call, sent, spent, site, outcomes }) => {
      const measured = async (name: string, arm: Effect.Effect<void>) => {
        await call("whoami", {});
        const before = await spent();
        const { effects } = await Effect.runPromise(site.count("transport"));
        await Effect.runPromise(arm);
        const write = () => sent(() => call("send_transport", { conversation: "c-1", text: name, intentId: `i-${name}` }));
        const first = await write();
        const after = await spent();
        const again = await write();
        const plain = await sent(() => call("send_transport", { conversation: "c-1", text: name }));
        const counts = await Effect.runPromise(site.count("transport"));
        const charged = (key: string) => (after[key] ?? 0) - (before[key] ?? 0);
        return {
          first: first.value.error ?? field(first.value.result, "messageId") ?? first.value.result,
          requests: first.requests.transport,
          send: charged("route send"),
          day: charged("day"),
          effects: counts.effects - effects,
          again: again.value.error ?? field(again.value.result, "outcome"),
          more: again.requests,
          plain: plain.value.error ?? field(plain.value.result, "outcome") ?? plain.value.result,
          plainRequests: plain.requests,
        };
      };
      const cells = {
        misdirected: await measured("misdirected", site.misdirect(1)),
        lost: await measured("lost", site.dropReply),
        both: await measured("both", Effect.andThen(site.misdirect(1), site.dropReply)),
      };
      return { ...cells, outcomes: await outcomes(), origin: await Effect.runPromise(site.requestsAt("origin", "send")) };
    });
    const unknown = { first: "OutcomeUnknown", requests: 2, send: 2, day: 4, effects: 1, again: "OutcomeUnknown", more: {}, plain: "OutcomeUnknown", plainRequests: {} };
    expect(seen).toEqual({ misdirected: { ...unknown, first: { id: "c-1-m4" }, again: "committed", plain: "committed" }, lost: unknown, both: unknown, outcomes: ["committed", "maybe_committed", "maybe_committed"], origin: 0 });
  }, 120_000);
});
