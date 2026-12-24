import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { shifted } from "../platform-engine.ts";
import { type Answer, composed, composedBehindFront, field } from "./harness.ts";

const refusalOf = ({ error, meta }: Answer) => {
  const action = field(meta, "nextAction");
  return { error, next: field(action, "kind"), until: field(action, "until") ?? field(action, "after") };
};

describe("cooldowns of a signed-in account through its Chrome", () => {
  test("a read answered 429 holds a write with the same deadline and no request, also after a restart, and after the deadline a read reaches the site", async () => {
    const time = shifted();
    const start = Date.parse("2027-03-10T10:00:00.000Z");
    time.at(new Date(start).toISOString());
    const seen = await composedBehindFront({ clock: time.clock }, async ({ call, sent, restart }, front) => {
      const throttled = await front.during({ matches: (method, url) => method === "GET" && url.pathname === "/api/conversations/c-1", answer: () => new Response(null, { status: 429, headers: { "retry-after": "600" } }) }, () =>
        call("get_conversation", { id: "c-1" }),
      );
      const write = () => sent(() => call("send_message", { conversation: "c-1", text: "hello", intentId: "i-1" }));
      const held = await write();
      await restart();
      const afterRestart = await write();
      time.at(new Date(start + 660_000).toISOString());
      const later = await sent(() => call("get_conversation", { id: "c-1" }));
      return {
        throttled: refusalOf(throttled),
        held: { ...refusalOf(held.value), requests: held.requests },
        afterRestart: { ...refusalOf(afterRestart.value), requests: afterRestart.requests },
        later: { source: later.value.observation?.source, requests: later.requests },
      };
    });
    const { until } = seen.throttled;
    const refused = { error: "Cooldown", next: "wait_until", until };
    expect(seen).toEqual({ throttled: refused, held: { ...refused, requests: {} }, afterRestart: { ...refused, requests: {} }, later: { source: "live", requests: { conversation: 1 } } });
    expect(Date.parse(String(until)) - start).toBeWithin(600_000, 660_000);
  }, 120_000);

  test("a write answered 429 asks for the user only with the token of its own attempt, stays unknown otherwise, and is never sent again after the deadline or a restart", async () => {
    const time = shifted();
    const start = Date.parse("2027-03-10T10:00:00.000Z");
    const minute = (count: number) => time.at(new Date(start + count * 60_000).toISOString());
    minute(0);
    const replies = ["rate-limited", "rate-limited-foreign-token", "rate-limited-tokenless", "rate-limited-bare"] as const;
    const seen = await composed({ clock: time.clock }, async ({ call, sent, site, restart, outcomes }) => {
      const write = (reply: string) => call("send_message", { conversation: "c-1", text: reply, intentId: `i-${reply}` });
      const first = [];
      for (const [index, reply] of replies.entries()) {
        minute(index);
        await Effect.runPromise(site.reply("send", [reply]));
        const { value, requests } = await sent(() => write(reply));
        const held = await sent(() => call("get_conversation", { id: "c-2", fresh: true }));
        const { next, until } = refusalOf(value);
        first.push({ error: value.error, next, wait: typeof until, sends: requests.send, held: refusalOf(held.value).next, reads: held.requests });
      }
      minute(10);
      await restart();
      const again = await sent(async () => {
        const answers = [];
        for (const reply of replies) answers.push(await write(reply));
        return answers.map(({ error, result }) => error ?? field(result, "outcome"));
      });
      const { effects } = await Effect.runPromise(site.count("send"));
      return { first, again, effects, outcomes: await outcomes() };
    });
    const held = { sends: 1, held: "wait_until", reads: {} };
    const unknown = { error: "OutcomeUnknown", next: "check_outcome", wait: "undefined" as const, ...held };
    expect(seen).toEqual({
      first: [
        { error: "Cooldown", next: "ask_before_new_attempt", wait: "string", ...held },
        unknown,
        unknown,
        unknown,
      ],
      again: { value: ["AttemptRejected", "OutcomeUnknown", "OutcomeUnknown", "OutcomeUnknown"], requests: {}, proved: false },
      effects: 0,
      outcomes: ["rejected", "maybe_committed", "maybe_committed", "maybe_committed"],
    });
  }, 120_000);
});
