import { describe, expect, test } from "bun:test";
import { storeRows } from "../platform-engine.ts";
import { type Answer, composed, composedBehindFront, field, listIn, rewritten } from "./harness.ts";

const longestCall = 60_000;
const clockDifference = 500;

describe("the request counts of a signed-in account through its Chrome", () => {
  test("a list with details sends one request for an empty list, one more per conversation up to two, and refuses three before any detail", async () => {
    const seen = await composedBehindFront({}, async ({ call, sent }, front) => {
      const listed = async (limit: number) => {
        const { value, requests } = await sent(() => call("list_conversation_details", { limit }));
        return { answer: value.error ?? listIn(value.result, "items").length, requests };
      };
      const empty = await front.during({ matches: (_, url) => url.pathname === "/api/conversations", answer: rewritten((body) => ({ ...body, items: [], next: null, end: true })) }, () => listed(1));
      return { empty, one: await listed(1), two: await listed(2), three: await listed(3) };
    });
    expect(seen).toEqual({
      empty: { answer: 0, requests: { conversations: 1 } },
      one: { answer: 1, requests: { conversations: 1, conversation: 1 } },
      two: { answer: 2, requests: { conversations: 1, conversation: 2 } },
      three: { answer: "UpstreamChanged", requests: { conversations: 1 } },
    });
  }, 120_000);

  test("5,000 messages of one conversation or one page pass, and 5,001 give ResultTooLarge and store nothing", async () => {
    const messages = (count: number) => Array.from({ length: count }, (_, index) => ({ id: `m-${index}`, text: "", sentAt: "", direction: null }));
    const seen = await composedBehindFront({}, async ({ call, root }, front) => {
      const lengthOf = (name: string, answer: Answer) => answer.error ?? listIn(answer.result, name).length;
      const nested = (count: number) =>
        front.during({ matches: (_, url) => url.pathname === "/api/conversations/c-1", answer: rewritten((body) => ({ ...body, conversation: { id: "c-1", title: "Pat and Ada", messages: messages(count) } })) }, async () =>
          lengthOf("messages", await call("get_conversation", { id: "c-1", fresh: true })),
        );
      const listed = (count: number) =>
        front.during({ matches: (_, url) => url.pathname === "/api/conversations/c-2/messages", answer: rewritten((body) => ({ ...body, messages: messages(count), next: null, end: true })) }, async () =>
          lengthOf("items", await call("list_messages", { conversation: "c-2" })),
        );
      const stored = (kind: string) => storeRows(root, "a", `SELECT count(*) FROM entity WHERE kind = '${kind}' AND id NOT LIKE 'marker%'`);
      const above = [await nested(5_001), await listed(5_001)];
      const kept = [stored("conversation"), stored("message"), storeRows(root, "a", "SELECT count(*) FROM coverage")];
      return { above, kept, exact: [await nested(5_000), await listed(5_000)] };
    });
    expect(seen).toEqual({ above: ["ResultTooLarge", "ResultTooLarge"], kept: [[[0]], [[0]], [[0]]], exact: [5_000, 5_000] });
  }, 120_000);

  test("a lookup with its read sends two requests, a write two reads and one mutation, and a stored answer none", async () => {
    const seen = await composed({}, async ({ call, sent }) => {
      const asked = async (tool: string, input: Parameters<typeof call>[1]) => {
        const { value, requests } = await sent(() => call(tool, input));
        return { answer: value.error ?? field(value.result, "id"), requests };
      };
      return {
        lookup: await asked("read_conversation", { with: "pat" }),
        write: await asked("send_message", { conversation: "c-1", text: "hello", intentId: "i-1" }),
        live: await asked("get_conversation", { id: "c-1" }),
        stored: await asked("get_conversation", { id: "c-1" }),
      };
    });
    expect(seen).toEqual({
      lookup: { answer: "c-1", requests: { search: 1, conversation: 1 } },
      write: { answer: "c-1-m4", requests: { conversation: 1, compose: 1, send: 1 } },
      live: { answer: "c-1", requests: { conversation: 1 } },
      stored: { answer: "c-1", requests: {} },
    });
  }, 120_000);

  test("a body of 786,432 bytes passes, one byte more gives ResultTooLarge and stores nothing, and a larger body is cancelled before its end", async () => {
    const seen = await composedBehindFront({}, async ({ call, root }, front) => {
      const padded = (bytes: number) => async (forward: () => Promise<Response>) => {
        const body = await (await forward()).text();
        return new Response(body + " ".repeat(bytes - Buffer.byteLength(body)), { headers: { "content-type": "application/json" } });
      };
      const conversation = (id: string) => (_: string, url: URL) => url.pathname === `/api/conversations/${id}`;
      const read = (id: string, bytes: number) => front.during({ matches: conversation(id), answer: padded(bytes) }, async () => {
        const answer = await call("get_conversation", { id });
        return answer.error ?? field(answer.result, "id");
      });
      const above = await read("c-1", 786_433);
      const stored = storeRows(root, "a", "SELECT id FROM entity WHERE kind = 'conversation' AND id LIKE 'c-%'");
      const exact = await read("c-2", 786_432);
      const cancelled = Promise.withResolvers<string>();
      const endless = new ReadableStream<Uint8Array>({
        pull: async (controller) => {
          await Bun.sleep(5);
          controller.enqueue(new Uint8Array(65_536).fill(32));
        },
        cancel: () => cancelled.resolve("cancelled"),
      });
      const streamed = await front.during({ matches: conversation("c-3"), answer: () => new Response(endless, { headers: { "content-type": "application/json" } }) }, async () => (await call("get_conversation", { id: "c-3" })).error);
      return { above, stored, exact, streamed, end: await Promise.race([cancelled.promise, Bun.sleep(10_000).then(() => "running")]) };
    });
    expect(seen).toEqual({ above: "ResultTooLarge", stored: [], exact: "c-2", streamed: "ResultTooLarge", end: "cancelled" });
  }, 120_000);

  test("a result of 1,044,480 bytes with characters outside ASCII passes, and one byte more gives ResultTooLarge", async () => {
    const seen = await composedBehindFront({}, async ({ call }, front) => {
      const detail = (id: string, title: string) => ({ id, title, messages: [] });
      const bare = Buffer.byteLength(JSON.stringify({ items: [detail("c-1", ""), detail("c-2", "")] }));
      const sized = (bytes: number) => {
        const free = bytes - bare;
        const half = Math.floor(free / 2);
        const filled = (count: number) => "é".repeat(Math.floor(count / 2)) + "x".repeat(count % 2);
        const titles: Readonly<Record<string, string>> = { "c-1": filled(half), "c-2": filled(free - half) };
        return front.during(
          {
            matches: (_, url) => /^\/api\/conversations\/c-[12]$/u.test(url.pathname),
            answer: (_, url) => {
              const id = url.pathname.slice("/api/conversations/".length);
              return Response.json({ account: "a", conversation: detail(id, titles[id] ?? "") });
            },
          },
          async () => {
            const { error, result } = await call("list_conversation_details", { limit: 2 });
            return error ?? Buffer.byteLength(JSON.stringify(result));
          },
        );
      };
      return [await sized(1_044_480), await sized(1_044_481)];
    });
    expect(seen).toEqual([1_044_480, "ResultTooLarge"]);
  }, 120_000);

  test("a reply after 55 seconds passes, and a reply that takes longer than 60 seconds is aborted in the page and stores nothing", async () => {
    const seen = await composedBehindFront({}, async ({ call, root }, front) => {
      const aborted = Promise.withResolvers<string>();
      await call("whoami", {});
      const start = performance.now();
      const conversation = (id: string) => (_: string, url: URL) => url.pathname === `/api/conversations/${id}`;
      const late = front.during(
        {
          matches: conversation("c-2"),
          answer: () =>
            new Response(
              new ReadableStream<Uint8Array>({
                pull: async (controller) => {
                  await Bun.sleep(1_000);
                  controller.enqueue(new Uint8Array(1).fill(32));
                },
                cancel: () => aborted.resolve("aborted"),
              }),
              { headers: { "content-type": "application/json" } },
            ),
        },
        async () => {
          const { error } = await call("get_conversation", { id: "c-2" });
          return { error, waited: performance.now() - start };
        },
      );
      const slow = front.during(
        {
          matches: conversation("c-1"),
          answer: async (forward) => {
            await Bun.sleep(55_000);
            return forward();
          },
        },
        async () => field((await call("get_conversation", { id: "c-1" })).result, "id"),
      );
      const [passed, refused] = await Promise.all([slow, late]);
      const end = await Promise.race([aborted.promise, Bun.sleep(5_000).then(() => "running")]);
      return { waited: refused.waited, outcome: { passed, refused: refused.error, end, stored: storeRows(root, "a", "SELECT id FROM entity WHERE kind = 'conversation' AND id LIKE 'c-%'") } };
    });
    expect(seen.outcome).toEqual({ passed: "c-1", refused: "NetworkUnavailable", end: "aborted", stored: [["c-1"]] });
    expect(seen.waited).toBeGreaterThan(longestCall - clockDifference);
  }, 120_000);
});
