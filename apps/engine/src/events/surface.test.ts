import { afterEach, describe, expect, test } from "bun:test";
import { errorMeta } from "@ownmcp.dev/contracts/errors";
import { FeedHead, FeedRead, FeedSnapshot } from "@ownmcp.dev/contracts/feed";
import type { Grant } from "@ownmcp.dev/contracts/grant";
import { Effect, Schema } from "effect";
import { actionOver, grantOver, integration, type McpReply, seededSite } from "../../test/platform-engine.ts";
import { feedClient } from "../../test/stream/feed-client.ts";
import { both, closing, forBoth, lineOf, linesOf, messageReaders, type Who } from "../../test/stream/feeds.ts";
import { closeRoutes, post, raw, rpc, until } from "../../test/tailscale-route/harness.ts";
import { registrationOf, servedAt } from "../../test/tailscale-route/served.ts";
import { freshGrant, stdio, tailscale } from "../profiles.ts";
import { Delivered, type Session } from "./delivered.ts";
import { uriOfFeed } from "./surface.ts";

afterEach(closeRoutes);

type Fields = Readonly<Record<string, Schema.Json>>;

type Assistant = {
  readonly principal: Grant["principal"];
  readonly ask: (method: string, params?: Fields, meta?: Fields) => Promise<McpReply>;
  readonly watch: () => Promise<() => number>;
};

const strict = { onExcessProperty: "error" } as const;

const snapshotIn = Schema.decodeUnknownSync(FeedSnapshot, strict);

const readIn = Schema.decodeUnknownSync(FeedRead, strict);

const headIn = Schema.decodeUnknownSync(Schema.fromJsonString(FeedHead), strict);

const revisionIn = Schema.decodeUnknownSync(Schema.Struct({ revision: Schema.String }));

const listChanged = "notifications/resources/list_changed";

const subscription = "io.modelcontextprotocol/subscriptionId";

const uriOf = (account: string) => uriOfFeed({ integration, account });

const Resources = Schema.Struct({ resources: Schema.Array(Schema.Struct({ uri: Schema.String })) });

const Contents = Schema.Struct({ contents: Schema.Tuple([Schema.Struct({ uri: Schema.String, mimeType: Schema.String, text: Schema.String })]) });

const engineWith = async () => {
  const site = seededSite();
  const engine = await servedAt({ accounts: ["a", "b"], executor: () => site.executor });
  await engine.switchOn();
  const { id, access } = await engine.signedIn();
  const local = await engine.local();
  const assistants: Record<Who, Assistant> = {
    profile: {
      principal: stdio("default"),
      ask: (method, params = {}, _meta = {}) => local.request(method, { ...params, _meta }),
      watch: async () => {
        void local.request("subscriptions/listen", { notifications: { resourcesListChanged: true } });
        await until(() => local.told("notifications/subscriptions/acknowledged").length > 0);
        return () => local.told(listChanged).length;
      },
    },
    registration: {
      principal: tailscale(registrationOf(id)),
      ask: async (method, params = {}, _meta = {}) => (await rpc(post(engine.route(), method, { ...params, _meta }, { path: "/mcp", token: access, ...(typeof params["uri"] === "string" ? { headers: { "mcp-name": params["uri"] } } : {}) }))).body,
      watch: async () => {
        const client = await raw(engine.route(), "subscriptions/listen", { notifications: { resourcesListChanged: true } }, { path: "/mcp", token: access });
        await client.until(({ text }) => text.includes("notifications/subscriptions/acknowledged"));
        return () => client.state.text.split(listChanged).length - 1;
      },
    },
  };
  const regrant = ({ principal }: Assistant, fields: Partial<Grant>) => grantOver(engine.target, { ...freshGrant(principal), ...fields }, ["a", "b"]);
  for (const assistant of Object.values(assistants)) await regrant(assistant, { selection: { kind: "allAccounts", defaultLevel: "readWrite" } });
  return { engine, assistants, regrant, requests: () => site.requests().length };
};

const called = async ({ ask }: Assistant, name: string, input: Fields, meta?: Fields) => (await ask("tools/call", { name, arguments: input }, meta)).result ?? {};

const answered = async (assistant: Assistant, name: string, input: Fields, meta?: Fields) => (await called(assistant, name, input, meta))["structuredContent"];

const feedsOf = async ({ ask }: Assistant) => Schema.decodeUnknownSync(Resources)((await ask("resources/list")).result).resources.map(({ uri }) => uri).filter((uri) => !uri.startsWith("ui://"));

const contentOf = async ({ ask }: Assistant, account: string, meta?: Fields) => Schema.decodeUnknownSync(Contents, strict)({ contents: (await ask("resources/read", { uri: uriOf(account) }, meta)).result?.["contents"] }).contents[0];

const headOf = async (assistant: Assistant, account = "a", meta?: Fields) => headIn((await contentOf(assistant, account, meta)).text);

const refusalOf = async ({ ask }: Assistant, uri: string) => JSON.parse(JSON.stringify((await ask("resources/read", { uri })).error ?? "answered").replaceAll(uri, "<uri>"));

const narrowed: Partial<Grant> = { selection: { kind: "namedAccounts" }, entries: [{ kind: "account", account: "a", integration, level: "read", exceptions: [] }] };

const messagesOf = (assistant: Assistant, conversation: string) => called(assistant, "list_messages", { account: "a", conversation });

const listing = async (assistant: Assistant) => {
  await called(assistant, "list_conversations", { account: "a" });
  await messagesOf(assistant, "c-1");
};

const isLater = (line: string) => line.startsWith("message/c-2");

describe("the resources of an assistant", () => {
  test("hold one address for each account that it may read, lose one with the right and say so once, and get it back", async () => {
    const { assistants, regrant } = await engineWith();
    const observed = await forBoth(async (who) => {
      const assistant = assistants[who];
      const before = await feedsOf(assistant);
      const told = await assistant.watch();
      await regrant(assistant, narrowed);
      await until(() => told() > 0);
      const after = { feeds: await feedsOf(assistant), told: told() };
      await regrant(assistant, {});
      await until(() => told() > 1);
      return { before, after, again: await feedsOf(assistant) };
    });
    const all = [uriOf("a"), uriOf("b")];
    expect(observed).toEqual(both({ before: all, after: { feeds: [uriOf("a")], told: 1 }, again: all }));
  });

  test("answer a hidden account as they answer an unknown one", async () => {
    const { assistants, regrant } = await engineWith();
    const observed = await forBoth(async (who) => {
      await regrant(assistants[who], narrowed);
      return { hidden: await refusalOf(assistants[who], uriOf("b")), unknown: await refusalOf(assistants[who], uriOf("nobody")) };
    });
    for (const { hidden, unknown } of Object.values(observed)) {
      expect(hidden).toEqual(unknown);
      expect(hidden).toMatchObject({ code: -32602 });
    }
  });

  test("give the head of the history as one text, from which a read finds nothing new until something changes", async () => {
    const { assistants } = await engineWith();
    await listing(assistants.profile);
    const heads = await forBoth(async (who) => {
      const { uri, mimeType, text } = await contentOf(assistants[who], "a");
      const head = headIn(text);
      const page = readIn(await answered(assistants[who], "ownmcp_event_read", { account: "a", after: head.head }));
      return { head, seen: { uri, mimeType, delivered: head.delivered, items: page.items, place: page.position === head.head } };
    });
    expect({ profile: heads.profile.seen, registration: heads.registration.seen }).toEqual(both({ uri: uriOf("a"), mimeType: "application/json", delivered: null, items: [], place: true }));
    await messagesOf(assistants.profile, "c-2");
    const later = await forBoth(async (who) => linesOf(readIn(await answered(assistants[who], "ownmcp_event_read", { account: "a", after: heads[who].head.head }))));
    expect(later.profile.some(isLater)).toBe(true);
    expect(later.registration).toEqual(later.profile);
  });
});

describe("the two reads as tools and on the command line", () => {
  test("follow an account from its snapshot, over stdio and the private network", async () => {
    const { assistants } = await engineWith();
    await listing(assistants.profile);
    const clients = await forBoth(async (who) => {
      const client = feedClient();
      client.snapshot(snapshotIn(await answered(assistants[who], "ownmcp_feed_snapshot", { account: "a" })));
      return client;
    });
    const before = await forBoth(async (who) => Object.keys(clients[who].contents()).length);
    await messagesOf(assistants.profile, "c-2");
    const observed = await forBoth(async (who) => {
      const client = clients[who];
      client.read(readIn(await answered(assistants[who], "ownmcp_event_read", { account: "a", after: client.place()?.position ?? "" })));
      const fresh = snapshotIn(await answered(assistants[who], "ownmcp_feed_snapshot", { account: "a" }));
      const whole = feedClient();
      whole.snapshot(fresh);
      return { grown: Object.keys(client.contents()).length > before[who], same: JSON.stringify(client.contents()) === JSON.stringify(whole.contents()), later: fresh.entities.map(lineOf).some(isLater) };
    });
    expect(observed).toEqual(both({ grown: true, same: true, later: true }));
  });

  test("answer outside the active times of the account and send nothing to the site", async () => {
    const { engine, assistants, requests } = await engineWith();
    await listing(assistants.profile);
    const { position } = snapshotIn(await engine.action("feed snapshot", { account: "a" }));
    const starts = await forBoth(async (who) => snapshotIn(await answered(assistants[who], "ownmcp_feed_snapshot", { account: "a" })).position);
    await messagesOf(assistants.profile, "c-2");
    const { revision } = revisionIn(await engine.action("schedule show", { account: "a" }));
    await engine.action("schedule set", { account: "a", rules: [{ rule: { weekdays: ["monday"], start: "00:00", end: "00:01", zone: "Etc/UTC", interval: 52, anchor: "2000-01-03" } }], on: true, expectedRevision: revision });
    const refused = (await called(assistants.profile, "whoami", { account: "a" }))["isError"];
    const before = requests();
    const observed = await forBoth(async (who) => ({
      read: linesOf(readIn(await answered(assistants[who], "ownmcp_event_read", { account: "a", after: starts[who] }))).some(isLater),
      snapshot: snapshotIn(await answered(assistants[who], "ownmcp_feed_snapshot", { account: "a" })).entities.map(lineOf).some(isLater),
      head: (await headOf(assistants[who])).head === starts[who],
    }));
    const owner = readIn(await engine.action("event read", { account: "a", after: position })).items.length > 0;
    expect({ refused, observed, owner, requests: requests() - before }).toEqual({ refused: true, observed: both({ read: true, snapshot: true, head: false }), owner: true, requests: 0 });
  });

  test("answer an outdated position with the way on, in the metadata and as a line of the text", async () => {
    const { assistants, regrant } = await engineWith();
    await listing(assistants.profile);
    const observed = await forBoth(async (who) => {
      const { position } = snapshotIn(await answered(assistants[who], "ownmcp_feed_snapshot", { account: "a" }));
      await regrant(assistants[who], closing(messageReaders));
      const { isError, content, _meta } = await called(assistants[who], "ownmcp_event_read", { account: "a", after: position });
      const { details } = Schema.decodeUnknownSync(Schema.Struct({ class: Schema.Literal("EventHistoryExpired"), details: Schema.Struct({ restartFrom: Schema.String }) }))(Object(_meta)[errorMeta]);
      const on = readIn(await answered(assistants[who], "ownmcp_event_read", { account: "a", after: details.restartFrom }));
      const { notSearched } = snapshotIn(await answered(assistants[who], "ownmcp_feed_snapshot", { account: "a" }));
      return { isError, line: JSON.stringify(content).includes(`Recovery: ${JSON.stringify({ restartFrom: details.restartFrom }).replaceAll('"', '\\\\\\"')}`), items: on.items, notSearched };
    });
    expect(observed).toEqual(both({ isError: true, line: true, items: [], notSearched: ["conversation", "message"] }));
  });

  test("give the owner the whole account on the command line, and refuse there a position of an assistant", async () => {
    const { engine, assistants } = await engineWith();
    await listing(assistants.profile);
    const mine = snapshotIn(await engine.action("feed snapshot", { account: "a" }));
    const theirs = snapshotIn(await answered(assistants.profile, "ownmcp_feed_snapshot", { account: "a" }));
    const page = readIn(await engine.action("event read", { account: "a", after: mine.position }));
    const refused = await actionOver(engine.target, "event read", { account: "a", after: theirs.position });
    expect({ entities: mine.entities, notSearched: mine.notSearched, items: page.items, refused }).toMatchObject({ entities: theirs.entities, notSearched: [], items: [], refused: { failure: { _tag: "InputInvalid", paths: ["/after"] } } });
    expect(mine.entities.length).toBeGreaterThan(0);
  });
});

test("a read that names a listen moves the position which the head of that listen shows", async () => {
  const { assistants } = await engineWith();
  await listing(assistants.profile);
  const delivered = await Effect.runPromise(Delivered.use(Effect.succeed));
  const { read } = delivered;
  const sessions: Array<Session> = [];
  Object.assign(delivered, {
    read: (...[session, ...rest]: Parameters<typeof read>) => {
      if (session !== undefined) sessions.push(session);
      read(session, ...rest);
    },
  });
  try {
    const observed = await forBoth(async (who) => {
      const assistant = assistants[who];
      const { position } = snapshotIn(await answered(assistant, "ownmcp_feed_snapshot", { account: "a" }));
      await answered(assistant, "ownmcp_event_read", { account: "a", after: position });
      const session = sessions.at(-1);
      if (session === undefined) throw new Error("The read came from no session.");
      const feed = { integration, account: "a" };
      const ends = ["s-1", "s-2"].map((named) => delivered.opened({ session, subscription: named, feed }));
      const before = (await headOf(assistant, "a", { [subscription]: "s-1" })).delivered;
      await answered(assistant, "ownmcp_event_read", { account: "a", after: position }, { [subscription]: "s-1" });
      const heads = [await headOf(assistant, "a", { [subscription]: "s-1" }), await headOf(assistant, "a", { [subscription]: "s-2" }), await headOf(assistant)];
      for (const end of ends) end();
      return { before, reached: heads.map((head) => (head.delivered === null ? null : head.delivered === position)) };
    });
    expect(observed).toEqual(both({ before: null, reached: [true, null, null] }));
  } finally {
    Object.assign(delivered, { read });
  }
});
