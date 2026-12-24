import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { storeRows } from "../platform-engine.ts";
import { type Answer, composed, composedBehindFront, continuationOf, field, heldOnce, idsOf, listIn, midweek } from "./harness.ts";

const textsOf = ({ result }: Answer) => listIn(result, "messages").map((message) => field(message, "text"));

const seenIn = ({ error, observation }: Answer) => ({ error, source: observation?.source, readAt: observation?.readAt });

const conversationRead = (id: string) => (method: string, url: URL) => method === "GET" && url.pathname === `/api/conversations/${id}`;

const storedConversations = (root: string) => storeRows(root, "a", "SELECT id FROM entity WHERE kind = 'conversation' AND id LIKE 'c-%' ORDER BY id");

const storedMessages = (root: string) => storeRows(root, "a", "SELECT id, revision, read_at, body FROM entity WHERE kind = 'message' AND id LIKE 'c-%' ORDER BY id");

const postedMessages = (root: string) =>
  storeRows(root, "a", "SELECT id FROM entity WHERE kind = 'message' AND id LIKE 'c-%' AND entry IN (SELECT entry FROM search_text_a UNION SELECT entry FROM search_text_b) ORDER BY id");

describe("reads of a signed-in account through its Chrome", () => {
  test("a call that names the account b reads from the profile of b, while a answers with its own data", async () => {
    const seen = await composed({ accounts: ["a", "b"] }, async ({ call }) => {
      const read = async (account: string) => [(await call("whoami", {}, account)).result, field((await call("get_conversation", { id: "c-1" }, account)).result, "title")];
      return { a: await read("a"), b: await read("b") };
    });
    expect(seen).toEqual({ a: [{ id: "a" }, "Pat and Ada"], b: [{ id: "b" }, "Pat and Ben"] });
  }, 120_000);

  test("a second read answers from the mirror with the first read time and no request, and fresh: true sends one request with its own read time", async () => {
    const seen = await composed({}, async ({ call, sent }) => ({
      first: await sent(() => call("get_conversation", { id: "c-1" })),
      second: await sent(() => call("get_conversation", { id: "c-1" })),
      fresh: await sent(() => call("get_conversation", { id: "c-1", fresh: true })),
      third: await sent(() => call("get_conversation", { id: "c-1" })),
    }));
    const [first, fresh] = [seen.first.value.observation?.readAt ?? 0, seen.fresh.value.observation?.readAt ?? 0];
    expect(Object.values(seen).map(({ value, requests, proved }) => ({ ...seenIn(value), requests, proved }))).toEqual([
      { error: undefined, source: "live", readAt: first, requests: { conversation: 1 }, proved: true },
      { error: undefined, source: "mirror", readAt: first, requests: {}, proved: false },
      { error: undefined, source: "live", readAt: fresh, requests: { conversation: 1 }, proved: true },
      { error: undefined, source: "mirror", readAt: fresh, requests: {}, proved: false },
    ]);
    expect(seen.second.value.result).toEqual(seen.first.value.result);
    expect(fresh).toBeGreaterThan(first);
  }, 120_000);

  test("an author without a name keeps its id, an outgoing message without author names the account, and a message without direction names nobody, live and from the mirror", async () => {
    const seen = await composed({}, async ({ call }) => {
      const read = async (id: string) => {
        const { observation } = await call("get_conversation", { id });
        return { source: observation?.source, rows: observation?.rows };
      };
      return { named: [await read("c-1"), await read("c-1")], anonymous: [await read("c-3"), await read("c-3")] };
    });
    const row = (key: string, author: { readonly id: string; readonly name: string | null } | null) => ({ key, attribution: { author } });
    const named = [row("c-1-m1", { id: "p-1", name: "Pat" }), row("c-1-m2", { id: "a", name: "Ada" }), row("c-1-m3", { id: "p-1", name: null })];
    const anonymous = [row("c-3-m1", { id: "p-3", name: "Kim" }), row("c-3-m2", { id: "a", name: null }), row("c-3-m3", null)];
    expect(seen).toEqual({
      named: [
        { source: "live", rows: named },
        { source: "mirror", rows: named },
      ],
      anonymous: [
        { source: "live", rows: anonymous },
        { source: "mirror", rows: anonymous },
      ],
    });
  }, 120_000);

  test("after a restart with the site down, a stored conversation answers with its read time and starts no Chrome, and a fresh read or another conversation gives NetworkUnavailable", async () => {
    const seen = await composed({}, async ({ call, restart, stopSite, chromeStarts }) => {
      const first = await call("get_conversation", { id: "c-1" });
      await restart();
      await stopSite();
      const stored = await call("get_conversation", { id: "c-1" });
      const starts = chromeStarts();
      const [fresh, other] = await Promise.all([call("get_conversation", { id: "c-1", fresh: true }), call("get_conversation", { id: "c-2" })]);
      return { first, stored, starts, fresh: fresh.error, other: other.error };
    });
    expect({ stored: seenIn(seen.stored), starts: seen.starts, fresh: seen.fresh, other: seen.other }).toEqual({
      stored: { error: undefined, source: "mirror", readAt: seen.first.observation?.readAt },
      starts: 0,
      fresh: "NetworkUnavailable",
      other: "NetworkUnavailable",
    });
    expect(seen.stored.result).toEqual(seen.first.result);
  }, 120_000);

  test("at the limit of the read class a stored conversation still answers, and a fresh read and an unread page give RateLimited with no request", async () => {
    const seen = await composed({ clock: midweek() }, async ({ call, limitReads, sent }) => {
      await call("get_conversation", { id: "c-1" });
      await limitReads(1);
      return sent(async () => ({
        stored: (await call("get_conversation", { id: "c-1" })).observation?.source,
        fresh: (await call("get_conversation", { id: "c-1", fresh: true })).error,
        page: (await call("list_conversations", {})).error,
      }));
    });
    expect(seen).toEqual({ value: { stored: "mirror", fresh: "RateLimited", page: "RateLimited" }, requests: {}, proved: false });
  }, 120_000);

  test("a read by a former id reaches the site each time and stores no conversation, and the current id answers from the mirror", async () => {
    const seen = await composed({}, async ({ call, sent, root }) => {
      const former = await sent(async () => [await call("get_conversation", { id: "old-4" }), await call("get_conversation", { id: "old-4" })]);
      const stored = storedConversations(root);
      const current = await sent(async () => [await call("get_conversation", { id: "c-4" }), await call("get_conversation", { id: "c-4" })]);
      const summary = ({ value, requests }: typeof former) => ({ answers: value.map(({ result, observation }) => [field(result, "id"), observation?.source]), requests });
      return { former: summary(former), stored, current: summary(current) };
    });
    expect(seen).toEqual({
      former: {
        answers: [
          ["c-4", "live"],
          ["c-4", "live"],
        ],
        requests: { conversation: 2 },
      },
      stored: [],
      current: {
        answers: [
          ["c-4", "live"],
          ["c-4", "mirror"],
        ],
        requests: { conversation: 1 },
      },
    });
  }, 120_000);

  test("a read with a maximum age of 0 reaches the site each time and leaves the stored messages and their search entries as they were", async () => {
    const seen = await composed({}, async ({ call, sent, root }) => {
      await call("send_message", { conversation: "c-1", text: "Zebra", intentId: "i-1" });
      const first = await call("list_messages", { conversation: "c-1" });
      const second = await call("list_messages", { conversation: "c-1", continuation: continuationOf(first) ?? "" });
      const before = { rows: storedMessages(root), posted: postedMessages(root) };
      const receipts = await sent(async () => [await call("read_receipt", { id: "c-1-m4" }), await call("read_receipt", { id: "c-1-m4" })]);
      return {
        listed: [...idsOf(first), ...idsOf(second)],
        answers: receipts.value.map(({ result, observation }) => [result, observation?.source]),
        requests: receipts.requests,
        posted: before.posted,
        unchanged: Bun.deepEquals(before, { rows: storedMessages(root), posted: postedMessages(root) }),
      };
    });
    const receipt = { id: "c-1-m4", conversationId: "c-1" };
    expect(seen).toEqual({
      listed: ["c-1-m1", "c-1-m2", "c-1-m3", "c-1-m4"],
      answers: [
        [receipt, "live"],
        [receipt, "live"],
      ],
      requests: { receipt: 2 },
      posted: [["c-1-m1"], ["c-1-m2"], ["c-1-m3"], ["c-1-m4"]],
      unchanged: true,
    });
  }, 120_000);

  test("a read after a write to its conversation reaches the site and holds the new message", async () => {
    const seen = await composed({}, async ({ call }) => {
      await call("get_conversation", { id: "c-1" });
      const stored = await call("get_conversation", { id: "c-1" });
      await call("send_message", { conversation: "c-1", text: "hello", intentId: "i-1" });
      const after = await call("get_conversation", { id: "c-1" });
      return { stored: stored.observation?.source, after: after.observation?.source, texts: textsOf(after) };
    });
    expect(seen).toEqual({ stored: "mirror", after: "live", texts: ["Message 1", "Message 2", "Message 3", "hello"] });
  }, 120_000);

  test("a read whose reply is held across a write stores nothing, so the next read reaches the site and holds the new message", async () => {
    const seen = await composedBehindFront({}, async ({ call, root }, front) => {
      const held = heldOnce(conversationRead("c-1"));
      return front.during(held.rule, async () => {
        const reading = call("get_conversation", { id: "c-1" });
        await held.reachedBy(reading);
        const written = await call("send_message", { conversation: "c-1", text: "hello", intentId: "i-1" });
        held.release();
        const late = textsOf(await reading);
        const stored = storedConversations(root);
        const next = await call("get_conversation", { id: "c-1" });
        return { written: written.result, late, stored, next: next.observation?.source, texts: textsOf(next) };
      });
    });
    expect(seen).toEqual({ written: { id: "c-1-m4" }, late: ["Message 1", "Message 2", "Message 3"], stored: [], next: "live", texts: ["Message 1", "Message 2", "Message 3", "hello"] });
  }, 120_000);

  test("a read whose reply is held across a write of unknown outcome stores nothing, and after a restart the next read reaches the site and holds the new message", async () => {
    const seen = await composedBehindFront({}, async ({ call, root, site, restart }, front) => {
      const held = heldOnce(conversationRead("c-1"));
      return front.during(held.rule, async () => {
        const reading = call("get_conversation", { id: "c-1" });
        await held.reachedBy(reading);
        await Effect.runPromise(site.reply("send", ["bare-error"]));
        const written = await call("send_message", { conversation: "c-1", text: "hello", intentId: "i-1" });
        held.release();
        const late = textsOf(await reading);
        const stored = storedConversations(root);
        await restart();
        const next = await call("get_conversation", { id: "c-1" });
        return { written: written.error, late, stored, next: next.observation?.source, texts: textsOf(next) };
      });
    });
    expect(seen).toEqual({ written: "OutcomeUnknown", late: ["Message 1", "Message 2", "Message 3"], stored: [], next: "live", texts: ["Message 1", "Message 2", "Message 3", "hello"] });
  }, 120_000);
});
