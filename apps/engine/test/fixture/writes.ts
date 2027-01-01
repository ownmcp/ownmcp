import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { type StandIn, standInAt } from "../stand-in-site.ts";
import { type Answer, beforeLastCheck, composed, composedBehindFront, failingMarker, field, heldOnce, listIn, midweek, withheldOnce } from "./harness.ts";

const sends = (method: string, url: URL) => method === "POST" && url.pathname === "/api/conversations/c-1/messages";

const nextOf = ({ meta }: Answer) => field(field(meta, "nextAction"), "kind");

const said = ({ error, result }: Answer) => error ?? field(result, "outcome") ?? result;

const hello = { conversation: "c-1", text: "hello" };

const withText = (text: string) => (message: { readonly text: string }) => message.text === text;

describe("writes of a signed-in account through its Chrome", () => {
  test.each([
    ["before its send reaches the site", withheldOnce, 0, { intentId: "i-1" }],
    ["after its send is applied and before the reply", heldOnce, 1, { intentId: "i-1" }],
    ["after its send without an intent is applied and before the reply", heldOnce, 1, {}],
  ])("a write whose engine is killed %s stays unknown and charged, is listed once, and is not sent again by the same call or by equal content", async (_, holding, effects, intent) => {
    const seen = await composedBehindFront({ clock: midweek(), killable: true }, async ({ call, sent, site, restart, limited, spent, outcomes }, front) => {
      await limited("class", "message", 2);
      const held = holding(sends);
      await front.during(held.rule, async () => {
        await held.reachedBy(call("send_message", { ...hello, ...intent }));
        await restart();
        held.release();
      });
      const charged = (await spent())["class message"];
      const attempts = listIn((await call("ownmcp_attempt_list", { tool: "send_message" })).result, "attempts");
      const shown = await call("ownmcp_attempt_show", { attemptId: field(attempts[0], "attemptId") ?? null }, null);
      const again = await sent(async () => [await call("send_message", { ...hello, ...intent }), await call("send_message", hello), await call("send_message", { ...hello, text: "other" })]);
      const applied = await Effect.runPromise(site.messages("a", "c-1"));
      return {
        charged,
        listed: attempts.map((attempt) => field(attempt, "state")),
        shown: [field(shown.result, "state"), field(shown.result, "executor")],
        again: again.value.map((answer) => [answer.error, nextOf(answer)]),
        requests: again.requests,
        applied: applied.filter(withText("hello")).length,
        outcomes: await outcomes(),
      };
    });
    const open = ["OutcomeUnknown", "check_outcome"];
    expect(seen).toEqual({ charged: 2, listed: ["maybe_committed"], shown: ["maybe_committed", "desktop"], again: [open, open, ["RateLimited", "wait_until"]], requests: {}, applied: effects, outcomes: ["maybe_committed"] });
  }, 120_000);

  test.each([
    ["live read", "/api/conversations/c-1"],
    ["token read", "/api/compose"],
  ])("a write whose engine is killed during its %s has sent nothing, and the same intent sends it once", async (_, pathname) => {
    const seen = await composedBehindFront({ clock: midweek(), killable: true }, async ({ call, sent, site, restart, spent }, front) => {
      const held = withheldOnce((method, url) => method === "GET" && url.pathname === pathname);
      await front.during(held.rule, async () => {
        await held.reachedBy(call("send_message", { ...hello, intentId: "i-1" }));
        await restart();
        held.release();
      });
      const attempt = await call("ownmcp_attempt_show", { tool: "send_message", intentId: "i-1" });
      const before = await Effect.runPromise(site.count("send"));
      const again = await sent(() => call("send_message", { ...hello, intentId: "i-1" }));
      const third = await sent(() => call("send_message", { ...hello, intentId: "i-1" }));
      return { attempt: [field(attempt.result, "state"), field(attempt.result, "retry")], before: before.requests, again: said(again.value), sends: again.requests.send, third: said(third.value), more: third.requests, charged: (await spent())["class message"] };
    });
    expect(seen).toEqual({ attempt: ["not_sent", "as_is"], before: 0, again: { id: "c-1-m4" }, sends: 1, third: "committed", more: {}, charged: 2 });
  }, 120_000);

  const half = "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: 99\r\n\r\n{";

  test.each<readonly [string, StandIn | undefined, number]>([
    ["finds no site", undefined, 60_000],
    ["loses its reply halfway", { text: half, ends: true }, 60_000],
    ["gets no reply until the page gives up", {}, 1_000],
    ["gets half a reply until the page gives up", { text: half }, 1_000],
  ])("a write whose last account check %s sends nothing, and the same intent sends it once after the site is back", async (_, standIn, timeLimit) => {
    let leave = async () => {};
    const seen = await composed({ intercept: beforeLastCheck(() => leave(), timeLimit) }, async ({ call, sent, site, stopSite, startSite, outcomes, chromeStarts }) => {
      let back = startSite;
      leave = async () => {
        await stopSite();
        if (standIn === undefined) return;
        const { stop } = await standInAt(site.origin, standIn);
        back = async () => {
          await stop();
          await startSite();
        };
      };
      const write = () => call("send_message", { ...hello, intentId: "i-1" });
      const first = await sent(write);
      const { result } = await call("ownmcp_attempt_show", { tool: "send_message", intentId: "i-1" });
      await back();
      const second = await sent(write);
      const third = await sent(write);
      const applied = await Effect.runPromise(site.messages("a", "c-1"));
      return { first: first.value.error, requests: first.requests, stored: [field(result, "state"), field(result, "retry")], second: said(second.value), sends: second.requests.send, third: said(third.value), more: third.requests, applied: applied.filter(withText("hello")).length, outcomes: await outcomes(), starts: chromeStarts() };
    });
    expect(seen).toEqual({ first: "NetworkUnavailable", requests: { conversation: 1, compose: 1 }, stored: ["rejected", "as_is"], second: { id: "c-1-m4" }, sends: 1, third: "committed", more: {}, applied: 1, outcomes: ["rejected", "committed"], starts: 1 });
  }, 120_000);

  test("each reply that proves no success leaves the write unknown, a refusal with the token of the write rejects it, and none is sent again after a restart", async () => {
    const replies = ["accepted", "bare-error", "partial", "duplicate", "other-account", "refusal"] as const;
    const seen = await composed({}, async ({ call, sent, site, restart }) => {
      const write = (reply: string) => call("send_message", { conversation: "c-1", text: reply, intentId: `i-${reply}` });
      const each = async () => {
        const answers = [];
        for (const reply of replies) answers.push([reply, said(await write(reply))]);
        return Object.fromEntries(answers);
      };
      await Effect.runPromise(site.reply("send", replies));
      const first = await sent(each);
      await restart();
      const again = await sent(each);
      return { first: first.value, sends: first.requests.send, again: again.value, more: again.requests };
    });
    const unknown = Object.fromEntries(replies.map((reply) => [reply, "OutcomeUnknown"]));
    expect(seen).toEqual({ first: { ...unknown, refusal: "UpstreamChanged" }, sends: 6, again: { ...unknown, refusal: "AttemptRejected" }, more: {} });
  }, 120_000);

  test("the same message through the other name of the tool is the earlier write, also after a restart", async () => {
    const seen = await composed({}, async ({ call, sent, site, restart }) => {
      const first = await call("send_message", hello);
      const post = () => sent(() => call("post_message", { thread: "c-1", body: "hello" }));
      const before = await post();
      await restart();
      const after = await post();
      const applied = await Effect.runPromise(site.messages("a", "c-1"));
      return { first: first.result, attempt: first.attempt, repeated: [before, after].map(({ value, requests }) => ({ result: value.result, requests })), applied: applied.filter(withText("hello")).length };
    });
    const earlier = { result: { duplicateOf: seen.attempt ?? "", outcome: "committed" }, requests: {} };
    expect(seen).toEqual({ first: { id: "c-1-m4" }, attempt: expect.any(String), repeated: [earlier, earlier], applied: 1 });
  }, 120_000);

  test("two equal repeats of one write at the same time send it once more, and both name the same attempt", async () => {
    const seen = await composed({}, async ({ call, sent, site }) => {
      const first = await call("send_message", hello);
      const repeat = () => call("send_message", { ...hello, repeatOf: first.attempt ?? "" });
      const both = await sent(() => Promise.all([repeat(), repeat()]));
      const applied = await Effect.runPromise(site.messages("a", "c-1"));
      const attempts = both.value.map(({ attempt, result }) => attempt ?? field(result, "duplicateOf"));
      return { first: first.attempt, attempts, answers: both.value.map(said), sends: both.requests.send, applied: applied.filter(withText("hello")).length };
    });
    expect(seen.attempts[0]).toBe(seen.attempts[1] ?? "");
    expect(seen.attempts[0]).not.toBe(seen.first ?? "");
    expect({ answers: seen.answers, sends: seen.sends, applied: seen.applied }).toEqual({ answers: expect.arrayContaining([{ id: "c-1-m5" }, "committed"]), sends: 1, applied: 2 });
  }, 120_000);

  test("an equal write without an intent is the earlier one for the same profile on a new connection, also with the site down and no Chrome, and a new write for another profile", async () => {
    const seen = await composed({}, async ({ call, sent, site, connected, restart, stopSite, chromeStarts }) => {
      const first = await call("send_message", hello);
      const again = () => connected("default", (over) => over("send_message", hello));
      const same = await sent(again);
      const other = await sent(() => connected("second", (over) => over("send_message", hello)));
      const applied = await Effect.runPromise(site.messages("a", "c-1"));
      await restart();
      await stopSite();
      const down = await again();
      return { attempt: first.attempt, same: { result: same.value.result, requests: same.requests }, other: { result: other.value.result, sends: other.requests.send }, applied: applied.filter(withText("hello")).length, down: down.result, starts: chromeStarts() };
    });
    const earlier = { duplicateOf: seen.attempt ?? "", outcome: "committed" };
    expect(seen).toEqual({ attempt: expect.any(String), same: { result: earlier, requests: {} }, other: { result: { id: "c-1-m5" }, sends: 1 }, applied: 2, down: earlier, starts: 0 });
  }, 120_000);

  test("after a kill and a start with the accounts in another order, each account finds its own write, and a repeat of the open one sends nothing", async () => {
    const seen = await composedBehindFront({ accounts: ["a", "b"], killable: true }, async ({ call, sent, site, restart }, front) => {
      const done = await call("send_message", { ...hello, intentId: "i-1" });
      const held = heldOnce(sends);
      await front.during(held.rule, async () => {
        await held.reachedBy(call("send_message", { ...hello, text: "cut", intentId: "i-1" }, "b"));
        await restart(["b", "a"]);
        held.release();
      });
      const show = async (account: string) => field((await call("ownmcp_attempt_show", { tool: "send_message", intentId: "i-1" }, account)).result, "state");
      const states = { a: await show("a"), b: await show("b") };
      const open = field(listIn((await call("ownmcp_attempt_list", { tool: "send_message" }, "b")).result, "attempts")[0], "attemptId") ?? null;
      const refused = await sent(async () => [await call("send_message", { ...hello, repeatOf: done.attempt ?? "" }, "b"), await call("send_message", { ...hello, text: "cut", repeatOf: open }, "b")]);
      const repeat = await sent(() => call("send_message", { ...hello, repeatOf: done.attempt ?? "" }));
      const texts = async (account: "a" | "b") => (await Effect.runPromise(site.messages(account, "c-1"))).slice(3).map(({ text }) => text);
      return { states, refused: { answers: refused.value.map(({ error }) => error), requests: refused.requests }, repeat: { result: repeat.value.result, sends: repeat.requests.send }, a: await texts("a"), b: await texts("b") };
    });
    expect(seen).toEqual({
      states: { a: "committed", b: "maybe_committed" },
      refused: { answers: ["InputInvalid", "AttemptOpen"], requests: {} },
      repeat: { result: { id: "c-1-m5" }, sends: 1 },
      a: ["hello", "hello"],
      b: ["cut"],
    });
  }, 120_000);

  test.each([
    ["before", "not_sent"],
    ["after", "maybe_committed"],
  ] as const)("a write whose dispatch record fails %s it is stored is unknown to the caller and sends nothing, and after a restart its attempt is %s", async (failure, state) => {
    const marker = failingMarker();
    const seen = await composed({ stores: marker.stores }, async ({ call, sent, restart }) => {
      marker.arm(failure);
      const first = await sent(() => call("send_message", { ...hello, intentId: "i-1" }));
      await restart();
      const shown = await call("ownmcp_attempt_show", { tool: "send_message", intentId: "i-1" });
      return { fired: marker.fired(), first: first.value.error, requests: first.requests, shown: field(shown.result, "state") };
    });
    expect(seen).toEqual({ fired: true, first: "OutcomeUnknown", requests: { conversation: 1, compose: 1 }, shown: state });
  }, 120_000);

  test("two equal writes at once for the last free unit are one write, and another message has no unit left", async () => {
    const seen = await composed({ clock: midweek() }, async ({ call, sent, limited, spent }) => {
      await limited("class", "message", 2);
      const both = await sent(() => Promise.all([call("send_message", hello), call("send_message", hello)]));
      const other = await sent(() => call("send_message", { ...hello, text: "other" }));
      return { answers: both.value.map(said), sends: both.requests.send, other: other.value.error, more: other.requests, charged: (await spent())["class message"] };
    });
    expect(seen).toEqual({ answers: expect.arrayContaining([{ id: "c-1-m4" }, "committed"]), sends: 1, other: "RateLimited", more: {}, charged: 2 });
  }, 120_000);
});
