import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { storeRows } from "../platform-engine.ts";
import { type Answer, composed, composedBehindFront, continuationOf, idsOf, rewritten } from "./harness.ts";

const coverage = (root: string, account: string) => storeRows(root, account, "SELECT scope, kind FROM coverage");

const stored = (root: string, account: string) => storeRows(root, account, "SELECT id FROM entity WHERE kind = 'conversation' AND id LIKE 'c-%'");

const following = (answer: Answer) => {
  const continuation = continuationOf(answer);
  return continuation === undefined ? {} : { continuation };
};

const messagesOf = (conversation: string) => (method: string, url: URL) => method === "GET" && url.pathname === `/api/conversations/${conversation}/messages`;

const secondPage = (url: URL) => url.searchParams.has("after");

const generationsLater = (continuation: string, by: number) => {
  const start = continuation.lastIndexOf(":") + 1;
  const state = Object(JSON.parse(decodeURIComponent(continuation.slice(start))));
  return `${continuation.slice(0, start)}${encodeURIComponent(JSON.stringify({ ...state, generation: Number(state.generation) + by }))}`;
};

describe("paged lists of a signed-in account through its Chrome", () => {
  test("three calls with the returned continuation send one request each and list the five conversations once in order, with no continuation on the last page", async () => {
    const seen = await composed({}, async ({ call, sent }) => {
      const first = await sent(() => call("list_conversations", {}));
      const second = await sent(() => call("list_conversations", following(first.value)));
      const third = await sent(() => call("list_conversations", following(second.value)));
      return [first, second, third].map(({ value, requests }) => ({ ids: idsOf(value), more: continuationOf(value) !== undefined, requests }));
    });
    expect(seen).toEqual([
      { ids: ["c-1", "c-2"], more: true, requests: { conversations: 1 } },
      { ids: ["c-3", "c-4"], more: true, requests: { conversations: 1 } },
      { ids: ["c-5"], more: false, requests: { conversations: 1 } },
    ]);
  }, 120_000);

  test("sixteen conversations arrive once in order over a page of 15 and a page of 1, only the full sequence of one engine records coverage, and no page stores a conversation", async () => {
    const seen = await composed({ accounts: ["c"] }, async ({ call, root, restart }) => {
      const cut = await call("list_conversations", {}, "c");
      await restart();
      const end = await call("list_conversations", following(cut), "c");
      const afterEnd = coverage(root, "c");
      const first = await call("list_conversations", {}, "c");
      const afterFirst = coverage(root, "c");
      const second = await call("list_conversations", following(first), "c");
      return { end: idsOf(end), afterEnd, ids: [idsOf(first), idsOf(second)], afterFirst, afterBoth: coverage(root, "c"), stored: stored(root, "c") };
    });
    const ids = Array.from({ length: 16 }, (_, index) => `c-${index + 1}`);
    expect(seen).toEqual({ end: ["c-16"], afterEnd: [], ids: [ids.slice(0, 15), ids.slice(15)], afterFirst: [], afterBoth: [["conversation", "membership"]], stored: [] });
  }, 120_000);

  test("a relative next link is requested once with its encoded plus, and an empty page keeps its continuation", async () => {
    const seen = await composedBehindFront({}, async ({ call }, front) =>
      front.during(
        {
          matches: messagesOf("c-1"),
          answer: (forward, url) =>
            url.searchParams.get("after") === "one+two"
              ? Response.json({ account: "a", messages: [], next: "messages?after=c-1-m2", end: false })
              : secondPage(url)
                ? forward()
                : rewritten((body) => ({ ...body, next: "messages?after=one%2Btwo" }))(forward),
        },
        async () => {
          const first = await call("list_messages", { conversation: "c-1" });
          const empty = await call("list_messages", { conversation: "c-1", ...following(first) });
          const last = await call("list_messages", { conversation: "c-1", ...following(empty) });
          const pages = [first, empty, last];
          return { ids: pages.map(idsOf), more: pages.map((page) => continuationOf(page) !== undefined), requests: front.requests() };
        },
      ),
    );
    expect(seen).toEqual({
      ids: [["c-1-m1", "c-1-m2"], [], ["c-1-m3"]],
      more: [true, true, false],
      requests: ["GET /api/conversations/c-1/messages", "GET /api/conversations/c-1/messages?after=one%2Btwo", "GET /api/conversations/c-1/messages?after=c-1-m2"],
    });
  }, 120_000);

  test("a next link that changes the operation, adds an argument or leaves the origin is refused, and a redirected page gives Redirected", async () => {
    const seen = await composedBehindFront({}, async ({ call, site }, front) => {
      const linked = (next: string) =>
        front.during({ matches: messagesOf("c-1"), answer: rewritten((body) => ({ ...body, next })) }, async () => {
          const page = await call("list_messages", { conversation: "c-1" });
          return page.error ?? idsOf(page);
        });
      const refused = {
        control: await linked("messages?after=c-1-m2"),
        argument: await linked("messages?after=c-1-m2&unread=1"),
        otherThread: await linked("../c-2/messages?after=c-2-m2"),
        otherOperation: await linked("/api/conversations?after=c-1-m2"),
        otherOrigin: await linked(`${site.transportOrigin}/api/conversations/c-1/messages?after=c-1-m2`),
      };
      const first = await call("list_messages", { conversation: "c-1" });
      const redirected = await front.during({ matches: (method, url) => messagesOf("c-1")(method, url) && secondPage(url), answer: () => Response.redirect(`${site.secondOrigin}/landing`, 302) }, () =>
        call("list_messages", { conversation: "c-1", ...following(first) }),
      );
      return { ...refused, redirected: redirected.error, followed: await Effect.runPromise(site.secondOriginRequests) };
    });
    expect(seen).toEqual({
      control: ["c-1-m1", "c-1-m2"],
      argument: "UpstreamChanged",
      otherThread: "UpstreamChanged",
      otherOperation: "UpstreamChanged",
      otherOrigin: "OriginDenied",
      redirected: "Redirected",
      followed: 0,
    });
  }, 120_000);

  test("a continuation of another recipe generation gives CursorExpired and a damaged one InputInvalid, both with no request", async () => {
    const seen = await composed({}, async ({ call, sent }) => {
      const continuation = continuationOf(await call("list_messages", { conversation: "c-1" })) ?? "";
      const read = async (held: string) => {
        const { value, requests, proved } = await sent(() => call("list_messages", { conversation: "c-1", continuation: held }));
        return { answer: value.error ?? idsOf(value), requests, proved };
      };
      return { stale: await read(generationsLater(continuation, 1)), damaged: await read(continuation.slice(0, -4)), control: await read(generationsLater(continuation, 0)) };
    });
    expect(seen).toEqual({ stale: { answer: "CursorExpired", requests: {}, proved: false }, damaged: { answer: "InputInvalid", requests: {}, proved: false }, control: { answer: ["c-1-m3"], requests: { messages: 1 }, proved: true } });
  }, 120_000);
});
