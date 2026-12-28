import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { Effect } from "effect";
import { fixedPorts } from "../../../../fixtures/site/ports.ts";
import { mirrorLayout } from "../../src/mirror-layout.ts";
import { hasKey } from "../mirror-start.ts";
import { shifted, storeRows } from "../platform-engine.ts";
import { type Answer, composed, erasureKilledAfterIntent, field, listIn } from "./harness.ts";

const accounts = ["a", "b"] as const;

type Account = (typeof accounts)[number];

const each = async <A>(work: (account: Account) => Promise<A>) => ({ a: await work("a"), b: await work("b") });

const readIn = ({ error, result, observation }: Answer) => error ?? [field(result, "title"), observation?.source];

const searchable = (root: string, account: string) =>
  storeRows(root, account, "SELECT id FROM entity WHERE kind = 'message' AND id LIKE 'c-%' AND entry IN (SELECT entry FROM search_text_a UNION SELECT entry FROM search_text_b) ORDER BY id").flat();

const kept = `[location.origin, document.cookie.includes("kept=" + localStorage.getItem("kept")) ? localStorage.getItem("kept") : null]`;

const keep = (account: string) => `document.cookie = "kept=${account}; Path=/; Max-Age=3600"; localStorage.setItem("kept", "${account}"); true`;

describe("two accounts of one site, each in its own Chrome", () => {
  test("a and b read and write in turn with their own data, and their cookies, site storage, storage of a frame from another site, stored answers and search entries outlive a restart of the engine and a kill of Chrome", async () => {
    const seen = await composed({ accounts }, async ({ call, chromeStarts, inTabs, killChrome, onLocalhost, restart, root, sent, site }) => {
      await each((account) => call("send_message", { conversation: "c-1", text: `from ${account}` }, account));
      await each((account) => call("get_conversation", { id: "c-1" }, account));
      await each((account) => call("list_messages", { conversation: "c-1" }, account));
      await each((account) => inTabs(keep(account), account));
      await each((account) => onLocalhost("frame", `(localStorage.setItem("kept", "${account}"), true)`, account));
      const framed = () => each(async (account) => ({ frame: await onLocalhost("frame", `localStorage.getItem("kept")`, account), page: await onLocalhost("page", `localStorage.getItem("kept")`, account) }));
      await restart();
      const stored = await sent(() => each(async (account) => readIn(await call("get_conversation", { id: "c-1" }, account))));
      const search = await each(async (account) => searchable(root, account));
      const fresh = () => each(async (account) => readIn(await call("get_conversation", { id: "c-1", fresh: true }, account)));
      const live = await fresh();
      const restarted = [await each((account) => inTabs(kept, account)), await framed()];
      const starts = [chromeStarts()];
      await each(async (account) => killChrome(account));
      const again = await fresh();
      starts.push(chromeStarts());
      const killed = [await each((account) => inTabs(kept, account)), await framed()];
      const applied = await each(async (account) => (await Effect.runPromise(site.messages(account, "c-1"))).slice(3).map(({ text }) => text));
      return { stored, search, live, restarted, starts, again, killed, applied };
    });
    const own = (source: string) => ({ a: ["Pat and Ada", source], b: ["Pat and Ben", source] });
    const profile = (account: string) => [`http://127.0.0.1:${fixedPorts.origin}`, `http://127.0.0.1:${fixedPorts.transport}`].map((origin) => [origin, account]);
    const profiles = [
      { a: profile("a"), b: profile("b") },
      { a: { frame: "a", page: null }, b: { frame: "b", page: null } },
    ];
    expect(seen).toEqual({
      stored: { value: own("mirror"), requests: {}, proved: false },
      search: { a: ["c-1-m1", "c-1-m2"], b: ["c-1-m1", "c-1-m2"] },
      live: own("live"),
      restarted: profiles,
      starts: [2, 4],
      again: own("live"),
      killed: profiles,
      applied: { a: ["from a"], b: ["from b"] },
    });
  }, 120_000);

  test("with a signed out at the site, its stored conversation answers with its own content and no request, a fresh, an unread and an expired one give SignedOut, and a call without an account asks for one", async () => {
    const time = shifted();
    const start = Date.parse("2100-03-10T10:00:00.000Z");
    time.at(new Date(start).toISOString());
    const seen = await composed({ accounts, clock: time.clock }, async ({ call, inTabs, sent }) => {
      await each((account) => call("get_conversation", { id: "c-1" }, account));
      await inTabs(`fetch("/session", { method: "DELETE" }).then((response) => response.status)`, "a");
      const stored = await sent(() => each(async (account) => readIn(await call("get_conversation", { id: "c-1" }, account))));
      const live = [await call("get_conversation", { id: "c-1", fresh: true }), await call("get_conversation", { id: "c-2" }), await call("list_conversations", {})];
      const other = await call("get_conversation", { id: "c-2" }, "b");
      const open = await sent(() => call("get_conversation", { id: "c-1" }, null));
      time.at(new Date(start + 400_000).toISOString());
      live.push(await call("get_conversation", { id: "c-1" }));
      return { stored, live: live.map(readIn), other: readIn(other), open: [open.value.error, open.requests] };
    });
    expect(seen).toEqual({
      stored: { value: { a: ["Pat and Ada", "mirror"], b: ["Pat and Ben", "mirror"] }, requests: {}, proved: false },
      live: ["SignedOut", "SignedOut", "SignedOut", "SignedOut"],
      other: ["Lee and Ben", "live"],
      open: ["AccountRequired", {}],
    });
  }, 120_000);

  test("an erasure of a that was killed ends at the next start with the same selection, b answers from its store, and the earlier write of a stays recorded and is not sent again", async () => {
    const seen = await composed({ accounts }, async ({ call, restart, root, sent, site }) => {
      const write = (account: string) => call("send_message", { conversation: "c-1", text: "hello", intentId: "i-1" }, account);
      await each(write);
      await each((account) => call("get_conversation", { id: "c-1" }, account));
      const held = () => ({ store: existsSync(mirrorLayout(root).fileOf("a", "g1")), key: hasKey(root, "a", "g1") });
      const interrupted: Array<ReturnType<typeof held>> = [];
      await restart(accounts, {
        stopped: async () => {
          await erasureKilledAfterIntent(root, "a");
          interrupted.push(held());
        },
      });
      const after = await sent(async () => ({
        read: readIn(await call("get_conversation", { id: "c-1" }, "b")),
        again: await each(async (account) => {
          const answer = await write(account);
          return answer.error ?? field(answer.result, "outcome");
        }),
        attempts: await each(async (account) => listIn((await call("ownmcp_attempt_list", { tool: "send_message" }, account)).result, "attempts").map((attempt) => field(attempt, "state"))),
      }));
      const applied = await each(async (account) => (await Effect.runPromise(site.messages(account, "c-1"))).length - 3);
      return { interrupted, finished: held(), ...after.value, requests: after.requests, applied };
    });
    expect(seen).toEqual({
      interrupted: [{ store: true, key: true }],
      finished: { store: false, key: false },
      read: ["Pat and Ben", "mirror"],
      again: { a: "committed", b: "committed" },
      attempts: { a: ["committed"], b: ["committed"] },
      requests: {},
      applied: { a: 1, b: 1 },
    });
  }, 120_000);

  test("with the store key of a refused, a reads the site instead of its store, and b answers from its store, reads the site and writes", async () => {
    let locked = false;
    const seen = await composed({ accounts, stores: { unavailable: ({ purpose, account }) => locked && purpose === "mirror" && account === "a" } }, async ({ call, restart }) => {
      await each((account) => call("get_conversation", { id: "c-1" }, account));
      locked = true;
      await restart();
      const a = await call("get_conversation", { id: "c-1" });
      const b = [readIn(await call("get_conversation", { id: "c-1" }, "b")), readIn(await call("get_conversation", { id: "c-1", fresh: true }, "b")), (await call("send_message", { conversation: "c-1", text: "hello" }, "b")).result];
      return { a: readIn(a), b };
    });
    expect(seen).toEqual({ a: ["Pat and Ada", "live"], b: [["Pat and Ben", "mirror"], ["Pat and Ben", "live"], { id: "c-1-m4" }] });
  }, 120_000);

  test("with the key of the journal refused, a write and a stored or fresh read of either account give StoreLocked with no Chrome and no request", async () => {
    let locked = false;
    const seen = await composed({ accounts, stores: { unavailable: ({ purpose }) => locked && purpose === "journal" } }, async ({ call, chromeStarts, restart, sent }) => {
      await each((account) => call("get_conversation", { id: "c-1" }, account));
      locked = true;
      await restart();
      const refused = await sent(() =>
        each(async (account) => [
          (await call("send_message", { conversation: "c-1", text: "hello" }, account)).error,
          readIn(await call("get_conversation", { id: "c-1" }, account)),
          readIn(await call("get_conversation", { id: "c-1", fresh: true }, account)),
        ]),
      );
      return { refused: refused.value, requests: refused.requests, starts: chromeStarts() };
    });
    const none = ["StoreLocked", "StoreLocked", "StoreLocked"];
    expect(seen).toEqual({ refused: { a: none, b: none }, requests: {}, starts: 0 });
  }, 120_000);
});
