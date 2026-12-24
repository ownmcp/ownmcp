import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { shifted } from "../platform-engine.ts";
import { arrival, composed, field } from "./harness.ts";

describe("writes that Chrome repeats on its own and the site then throttles", () => {
  test("a write that arrived, whose reply is lost and whose repeat by Chrome is throttled as if it had no effect, is not sent again after the cooldown", async () => {
    const time = shifted();
    const start = Date.parse("2100-03-10T10:00:00.000Z");
    time.at(new Date(start).toISOString());
    const seen = await composed({ clock: time.clock }, async ({ call, sent, site }) => {
      await call("whoami", {});
      await Effect.runPromise(Effect.andThen(site.dropReply, site.limitRepeats("2")));
      const write = () => sent(() => call("send_transport", { conversation: "c-1", text: "once", intentId: "i-1" }));
      const first = await write();
      time.at(new Date(start + 600_000).toISOString());
      const again = await write();
      const messages = await Effect.runPromise(site.messages("a", "c-1"));
      return { first: first.value.error, requests: first.requests.transport, again: again.value.error, more: again.requests, arrived: messages.filter(({ text }) => text === "once").length };
    });
    expect(seen).toEqual({ first: "Cooldown", requests: 2, again: "AttemptRejected", more: {}, arrived: 1 });
  }, 120_000);

  test("two equal calls at once without an intent id put one message on the site and read the same advice, when it arrived and the repeat by Chrome is throttled for 120 s, for 0 s or until a time in the past", async () => {
    const time = shifted();
    const start = Date.parse("2100-03-10T10:00:00.000Z");
    const seen = await composed({ clock: time.clock }, async ({ call, sent, site }) => {
      const measured = async (text: string, minute: number, retryAfter: string) => {
        time.at(new Date(start + minute * 60_000).toISOString());
        await call("whoami", {});
        await Effect.runPromise(Effect.andThen(site.dropReply, site.limitRepeats(retryAfter)));
        const write = () => call("send_transport", { conversation: "c-1", text });
        const { value, requests } = await sent(() => Promise.all([write(), write()]));
        const messages = await Effect.runPromise(site.messages("a", "c-1"));
        return {
          answers: value.map(({ error, meta }) => [error, field(field(meta, "nextAction"), "kind")]),
          same: new Set(value.map((answer) => answer.text)).size === 1,
          requests: requests.transport,
          arrived: messages.filter((message) => message.text === text).length,
        };
      };
      return { running: await measured("running", 0, "120"), zero: await measured("zero", 10, "0"), past: await measured("past", 20, "Wed, 10 Mar 2100 09:00:00 GMT") };
    });
    const asks = ["Cooldown", "ask_before_new_attempt"];
    const once = { answers: [asks, asks], same: true, requests: 2, arrived: 1 };
    expect(seen).toEqual({ running: once, zero: once, past: once });
  }, 120_000);

  test("a write without an intent id whose engine is killed during its token read sends nothing during the cooldown of an equal one, which arrived and whose repeat by Chrome is throttled, and sends once after it", async () => {
    const time = shifted();
    const seen = await composed({ clock: time.clock, killable: true }, async ({ call, sent, site, restart }) => {
      const plain = { conversation: "c-1", text: "once" };
      const token = await Effect.runPromise(site.hold("compose", "before"));
      await arrival(Effect.runPromise(token.reached))(call("send_transport", plain));
      await restart();
      await Effect.runPromise(token.release);
      await call("whoami", {});
      await Effect.runPromise(Effect.andThen(site.dropReply, site.limitRepeats("120")));
      const written = async (input: typeof plain & { readonly intentId?: string }) => {
        const { value, requests } = await sent(() => call("send_transport", input));
        const messages = await Effect.runPromise(site.messages("a", "c-1"));
        return { answer: field(field(value.meta, "nextAction"), "kind") ?? value.result, requests: requests.transport ?? 0, arrived: messages.filter(({ text }) => text === "once").length };
      };
      const other = await written({ ...plain, intentId: "i-2" });
      const during = await written(plain);
      time.at(new Date(Date.now() + 130_000).toISOString());
      return { other, during, after: await written(plain) };
    });
    const asks = "ask_before_new_attempt";
    expect(seen).toEqual({ other: { answer: asks, requests: 2, arrived: 1 }, during: { answer: asks, requests: 0, arrived: 1 }, after: { answer: { id: "c-1-m5" }, requests: 1, arrived: 2 } });
  }, 120_000);
});

describe("writes that Chrome repeats on its own after the sign-in changed", () => {
  test.each([
    ["belongs to another account", "b", "SessionChanged"],
    ["is signed out", undefined, "SignedOut"],
  ] as const)("a write that arrived, whose reply is lost and whose repeat by Chrome finds a session that %s, stays unknown, an equal call sends nothing, and the next call learns it from its own check", async (_, successor, noticed) => {
    const seen = await composed({}, async ({ call, sent, site, outcomes }) => {
      await call("whoami", {});
      await Effect.runPromise(site.dropReplyAndSwitch(successor));
      const write = async () => {
        const { value, requests } = await sent(() => call("send_transport", { conversation: "c-1", text: "once" }));
        return { answer: value.error, advice: field(field(value.meta, "nextAction"), "kind"), requests };
      };
      const [first, equal] = [await write(), await write()];
      const next = (await call("whoami", {})).error;
      const arrived = async (account: "a" | "b") => (await Effect.runPromise(site.messages(account, "c-1"))).filter(({ text }) => text === "once").length;
      return { first: { ...first, requests: first.requests.transport }, equal, next, outcomes: await outcomes(), a: await arrived("a"), b: await arrived("b") };
    });
    const unknown = { answer: "OutcomeUnknown", advice: "check_outcome" };
    expect(seen).toEqual({ first: { ...unknown, requests: 2 }, equal: { ...unknown, requests: {} }, next: noticed, outcomes: ["maybe_committed"], a: 1, b: 0 });
  }, 120_000);
});
