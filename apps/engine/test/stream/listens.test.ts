import { afterEach, describe, expect, test } from "bun:test";
import { FeedHead, FeedRead, FeedSnapshot } from "@ownmcp.dev/contracts/feed";
import type { Grant } from "@ownmcp.dev/contracts/grant";
import { preface } from "@ownmcp.dev/protocol/interface";
import { Duration, Effect, Schema } from "effect";
import { uriOfFeed } from "../../src/events/surface.ts";
import { freshGrant, stdio, tailscale } from "../../src/profiles.ts";
import { dial, Transport } from "../../src/transport.ts";
import { requestLines, scratch } from "../harness.ts";
import { fixtureSite, grantOver, installationServedAt, integration, json, type McpReply, seededSite } from "../platform-engine.ts";
import { joinedIn } from "../registered-accounts.ts";
import { closeRoutes, onEnd, post, raw, rpc, until } from "../tailscale-route/harness.ts";
import { moving } from "../tailscale-route/issuer.ts";
import { registrationOf, servedAt } from "../tailscale-route/served.ts";
import { both, forBoth, messageReaders, type Who } from "./feeds.ts";

afterEach(closeRoutes);

type Fields = Readonly<Record<string, Schema.Json>>;

type Listening = { readonly updates: () => ReadonlyArray<unknown>; readonly isOpen: () => boolean };

type Remote = Listening & { readonly length: () => number };

type Local = Listening & { readonly cancel: () => void };

type Assistant = {
  readonly principal: Grant["principal"];
  readonly ask: (method: string, params?: Fields, meta?: Fields) => Promise<McpReply>;
  readonly listen: (...accounts: ReadonlyArray<string>) => Promise<Listening>;
};

const reached = (test: () => boolean) =>
  until(test).then(
    () => true,
    () => false,
  );

const listenMethod = "subscriptions/listen";

const acknowledged = "notifications/subscriptions/acknowledged";

const updated = "notifications/resources/updated";

const named = "io.modelcontextprotocol/subscriptionId";

const uriOf = (account: string) => uriOfFeed({ integration, account });

const subscribing = (accounts: ReadonlyArray<string>) => ({ notifications: { resourceSubscriptions: accounts.map(uriOf) } });

const Message = Schema.Struct({ method: Schema.optionalKey(Schema.String), params: Schema.optionalKey(Schema.Unknown) });

const Acknowledged = Schema.Struct({ _meta: Schema.Struct({ [named]: Schema.Union([Schema.String, Schema.Number]) }) });

const idIn = (acknowledgement: unknown) => Schema.decodeUnknownSync(Acknowledged)(acknowledgement)._meta[named];

const messagesIn = (text: string) => text.split("\n").flatMap((line) => (line.startsWith("data: ") && line.endsWith("}") ? [Schema.decodeUnknownSync(Schema.fromJsonString(Message))(line.slice(6))] : []));

const Update = Schema.Struct({ uri: Schema.String, _meta: Schema.Struct({ [named]: Schema.Union([Schema.String, Schema.Number]) }) });

const updateIn = Schema.decodeUnknownSync(Update, { onExcessProperty: "error" });

const waking = () => {
  const { clock, later } = moving();
  const sleepers = new Set<{ readonly until: number; readonly wake: () => void }>();
  const sleep = (duration: Duration.Duration) =>
    Duration.toMillis(duration) < 10_000
      ? clock.sleep(duration)
      : Effect.callback<void>((resume) => {
          const sleeper = { until: clock.currentTimeMillisUnsafe() + Duration.toMillis(duration), wake: () => resume(Effect.void) };
          sleepers.add(sleeper);
          return Effect.sync(() => void sleepers.delete(sleeper));
        });
  const moved = (ms: number) => {
    later(ms);
    for (const sleeper of [...sleepers].filter(({ until: due }) => due <= clock.currentTimeMillisUnsafe())) {
      sleepers.delete(sleeper);
      sleeper.wake();
    }
  };
  return { clock: { ...clock, sleep }, later: moved };
};

const engineWith = async (served: Parameters<typeof servedAt>[0], accounts: ReadonlyArray<string>) => {
  const [account = ""] = accounts;
  const engine = await servedAt({ ...served, time: waking(), accounts });
  await engine.switchOn();
  const { id, access, refresh } = await engine.signedIn();
  const local = await engine.local();
  let listens = 0;
  const listenRemotely = async (...accounts: ReadonlyArray<string>): Promise<Remote> => {
    const client = await raw(engine.route(), listenMethod, subscribing(accounts), { path: "/mcp", token: access });
    await client.until(({ text }) => text.includes(acknowledged));
    return {
      updates: () => messagesIn(client.state.text).flatMap(({ method, params }) => (method === updated ? [params] : [])),
      isOpen: () => !client.state.closed && !client.state.text.endsWith("0\r\n\r\n"),
      length: () => client.state.text.length,
    };
  };
  const listenLocally = async (...accounts: ReadonlyArray<string>): Promise<Local> => {
    listens += 1;
    const count = listens;
    void local.request(listenMethod, subscribing(accounts));
    await until(() => local.told(acknowledged).length >= count);
    const id = idIn(local.told(acknowledged)[count - 1]?.params);
    return {
      updates: () => local.told(updated).flatMap(({ params }) => (idIn(params) === id ? [params] : [])),
      isOpen: () => true,
      cancel: () => local.notify("notifications/cancelled", { requestId: id }),
    };
  };
  const assistants: Record<Who, Assistant> = {
    profile: {
      principal: stdio("default"),
      ask: (method, params = {}, _meta = {}) => local.request(method, { ...params, _meta }),
      listen: listenLocally,
    },
    registration: {
      principal: tailscale(registrationOf(id)),
      ask: async (method, params = {}, _meta = {}) => (await rpc(post(engine.route(), method, { ...params, _meta }, { path: "/mcp", token: access, ...(typeof params["uri"] === "string" ? { headers: { "mcp-name": params["uri"] } } : {}) }))).body,
      listen: listenRemotely,
    },
  };
  const regrant = ({ principal }: Assistant, fields: Partial<Grant>) => grantOver(engine.target, { ...freshGrant(principal), ...fields }, accounts);
  for (const assistant of Object.values(assistants)) await regrant(assistant, { selection: { kind: "allAccounts", defaultLevel: "readWrite" } });
  await called(assistants.profile, "list_conversations", { account });
  await called(assistants.profile, "list_messages", { account, conversation: "c-1" });
  return { engine, id, access, refresh, assistants, listenLocally, listenRemotely, regrant };
};

const seededEngine = () => {
  const site = seededSite();
  return engineWith({ executor: () => site.executor }, ["a", "b"]);
};

const joinedEngine = async () => {
  const root = scratch("listens");
  const [account = "", other = ""] = await joinedIn(root, 2);
  const site = fixtureSite(({ operation, account }) => {
    if (operation === "listConversations") return json(200, { account: { id: account }, items: [{ id: "c-1", title: "Pat" }], next: null, end: true, epoch: 1 });
    if (operation !== "listMessages") return undefined;
    return json(200, { account, messages: [{ id: "m-1", text: "Hi", sentAt: "2026-01-01T10:01:00.000Z", author: { id: "p-1", name: "Pat" }, direction: "in" }], next: null, end: true });
  });
  return { account, other, ...(await engineWith({ root, executor: () => site.executor }, [account, other])) };
};

type Revocable = Awaited<ReturnType<typeof joinedEngine>>;

const called = async ({ ask }: Assistant, name: string, input: Fields, meta?: Fields) => (await ask("tools/call", { name, arguments: input }, meta)).result?.["structuredContent"];

const snapshotOf = async (assistant: Assistant) => Schema.decodeUnknownSync(FeedSnapshot)(await called(assistant, "ownmcp_feed_snapshot", { account: "a" }));

const readOf = async (assistant: Assistant, after: string, meta?: Fields) => Schema.decodeUnknownSync(FeedRead)(await called(assistant, "ownmcp_event_read", { account: "a", after }, meta));

const Contents = Schema.Struct({ contents: Schema.Tuple([Schema.Struct({ text: Schema.fromJsonString(FeedHead) })]) });

const headOf = async ({ ask }: Assistant, meta: Fields) => Schema.decodeUnknownSync(Contents)((await ask("resources/read", { uri: uriOf("a") }, meta)).result).contents[0].text;

const only = (account: string): Partial<Grant> => ({ selection: { kind: "namedAccounts" }, entries: [{ kind: "account", account, integration, level: "read", exceptions: [] }] });

describe("a listen of an assistant on the feed of an account", () => {
  test("hears of a change with the address and an id alone, and is caught up once a read names that id", async () => {
    const { engine, assistants } = await seededEngine();
    const observed = await forBoth(async (who) => {
      const assistant = assistants[who];
      const listening = await assistant.listen("a");
      const idle = await assistant.listen("b");
      await until(() => listening.updates().length > 0);
      const { uri, _meta } = updateIn(listening.updates()[0]);
      const { position } = await snapshotOf(assistant);
      await readOf(assistant, position, _meta);
      const { delivered, head } = await headOf(assistant, _meta);
      return { uri, caughtUp: delivered === head, listening, idle, position };
    });
    const before = { profile: observed.profile.listening.updates().length, registration: observed.registration.listening.updates().length };
    await called(assistants.profile, "list_messages", { account: "a", conversation: "c-2" });
    const later = await forBoth(async (who) => {
      const { listening, idle, uri, caughtUp, position } = observed[who];
      await until(() => listening.updates().length > before[who]);
      const grown = (await readOf(assistants[who], position)).items.length > 0;
      return { uri, caughtUp, grown, others: idle.updates().filter((update) => updateIn(update).uri === uriOf("b")).length };
    });
    expect(later).toEqual(both({ uri: uriOf("a"), caughtUp: true, grown: true, others: 0 }));
  }, 60_000);

  test("is refused over the private network with 403 for an account outside the grant and for an unknown one alike, and with AccountPaused for a paused one", async () => {
    const { engine, access, assistants, regrant, account, other } = await joinedEngine();
    const refused = async (account: string) => {
      const { status, body } = await rpc(post(engine.route(), listenMethod, subscribing([account]), { path: "/mcp", token: access }));
      return { status, id: body.id, code: body.error.data.code };
    };
    await regrant(assistants.registration, only(account));
    const [hidden, unknown] = [await refused(other), await refused("nobody")];
    await engine.pause(account);
    expect({ hidden, unknown, paused: await refused(account) }).toEqual({ hidden: { status: 403, id: 1, code: "grant_denied" }, unknown: hidden, paused: { status: 400, id: 1, code: "account_paused" } });
  }, 60_000);

  test("ends over the private network when its account is paused, stays open over stdio, and neither hears of the account after the answer", async () => {
    const { engine, assistants, account } = await joinedEngine();
    const listening = await forBoth((who) => assistants[who].listen(account));
    for (const { updates } of Object.values(listening)) await until(() => updates().length > 0);
    const answer = await engine.pause(account);
    const before = { profile: listening.profile.updates().length, registration: listening.registration.updates().length };
    const isEnded = await reached(() => !listening.registration.isOpen());
    await engine.time.later(31_000);
    await assistants.profile.ask("tools/list");
    expect({ answer, isEnded, after: { profile: listening.profile.updates().length, registration: listening.registration.updates().length }, open: listening.profile.isOpen() }).toEqual({ answer: { account, state: "paused" }, isEnded: true, after: before, open: true });
  }, 60_000);

  test("ends over the private network when a grant closes the kinds of an account that it may still read, and gets no further byte", async () => {
    const { account, assistants, listenRemotely, regrant } = await joinedEngine();
    const listening = await listenRemotely(account);
    await until(() => listening.updates().length > 0);
    await regrant(assistants.registration, { selection: { kind: "namedAccounts" }, entries: [{ kind: "account", account, integration, level: "readWrite", exceptions: messageReaders }] });
    const length = listening.length();
    const isEnded = await reached(() => !listening.isOpen());
    const tools = (await assistants.registration.ask("tools/list")).result?.["tools"];
    expect({ isEnded, further: listening.length() - length, mayRead: JSON.stringify(tools).includes('"list_conversations"') }).toEqual({ isEnded: true, further: 0, mayRead: true });
  }, 60_000);

  test.each([
    ["its access token", ({ access }: Revocable) => access],
    ["the refresh token of its sign-in", ({ refresh }: Revocable) => refresh],
  ])("hears nothing more over the private network once %s is revoked, while a listen over stdio goes on", async (_, tokenOf) => {
    const revocable = await joinedEngine();
    const { engine, id, assistants, account } = revocable;
    const listening = await forBoth((who) => assistants[who].listen(account));
    for (const { updates } of Object.values(listening)) await until(() => updates().length > 0);
    const { status } = await engine.revoke(id, tokenOf(revocable));
    const before = { profile: listening.profile.updates().length, registration: listening.registration.updates().length };
    await engine.time.later(31_000);
    const goesOn = await reached(() => listening.profile.updates().length > before.profile);
    const isEnded = await reached(() => !listening.registration.isOpen());
    expect({ status, goesOn, isEnded, later: listening.registration.updates().length }).toEqual({ status: 200, goesOn: true, isEnded: true, later: before.registration });
  }, 60_000);

  test("gets no further byte and is over once its access token is revoked, although it had read everything", async () => {
    const { engine, id, access, assistants, listenRemotely } = await seededEngine();
    const listening = await listenRemotely("a");
    await until(() => listening.updates().length > 0);
    const { _meta } = updateIn(listening.updates()[0]);
    await readOf(assistants.registration, (await snapshotOf(assistants.registration)).position, _meta);
    const { status } = await engine.revoke(id, access);
    const length = listening.length();
    const isEnded = await reached(() => !listening.isOpen());
    expect({ status, isEnded, further: listening.length() - length }).toEqual({ status: 200, isEnded: true, further: 0 });
  }, 60_000);

  test("leaves nothing behind when it is cancelled over stdio, so a pause answers at once and names nobody", async () => {
    const { engine, account, listenLocally } = await joinedEngine();
    const cancelled = await listenLocally(account);
    const other = await listenLocally(account);
    await until(() => cancelled.updates().length > 0 && other.updates().length > 0);
    cancelled.cancel();
    const before = other.updates().length;
    await engine.time.later(31_000);
    await until(() => other.updates().length > before);
    let isAnswered = false;
    const pausing = engine.pause(account).finally(() => void (isAnswered = true));
    const atOnce = await reached(() => isAnswered);
    if (!atOnce) await engine.time.later(10_001);
    expect({ atOnce, answer: await pausing }).toEqual({ atOnce: true, answer: { account, state: "paused" } });
  }, 60_000);

  test("hears of the tools and of the feed in one listen", async () => {
    const { engine, access, account, assistants, regrant } = await joinedEngine();
    const client = await raw(engine.route(), listenMethod, { notifications: { toolsListChanged: true, resourceSubscriptions: [uriOf(account)] } }, { path: "/mcp", token: access });
    await client.until(({ text }) => text.includes(updated));
    await regrant(assistants.registration, only(account));
    const hearsTools = await reached(() => client.state.text.includes("notifications/tools/list_changed"));
    const seen = client.state.text.split(updated).length;
    await engine.time.later(31_000);
    const hearsFeed = await reached(() => client.state.text.split(updated).length > seen);
    expect({ hearsTools, hearsFeed, isClosed: client.state.closed }).toEqual({ hearsTools: true, hearsFeed: true, isClosed: false });
  }, 60_000);

  test("opens on two accounts in either order while the grant changes, and hears of both", async () => {
    const { assistants, regrant } = await seededEngine();
    await called(assistants.profile, "list_messages", { account: "b", conversation: "c-1" });
    const changing = (async () => {
      for (let turn = 0; turn < 10; turn += 1) await regrant(assistants.registration, { selection: { kind: "allAccounts", defaultLevel: turn % 2 === 0 ? "read" : "readWrite" } });
    })();
    const listens = await Promise.all(Array.from({ length: 10 }, (_, at) => assistants.registration.listen(...(at % 2 === 0 ? ["a", "b"] : ["b", "a"]))));
    await changing;
    const uris = ({ updates }: Listening) => [...new Set(updates().map((update) => updateIn(update).uri))].sort();
    const hears = await Promise.all(listens.map((listening) => reached(() => uris(listening).length === 2)));
    expect({ hears, uris: listens.map(uris) }).toEqual({ hears: listens.map(() => true), uris: listens.map(() => [uriOf("a"), uriOf("b")]) });
  }, 60_000);

  test("is refused as AssistantOutdated on a connection without a control link, like the two reads", async () => {
    const { engine } = await seededEngine();
    const duplex = await Effect.runPromise(dial(engine.target).pipe(Effect.provide(Transport.layer)));
    onEnd(async () => duplex.destroy());
    await duplex.write(preface("mcp", "default", installationServedAt(engine.target)));
    let text = "";
    void (async () => {
      for await (const chunk of duplex.readable) text += new TextDecoder().decode(chunk);
    })().catch(() => undefined);
    const answers = () => text.split("\n").filter((line) => line.includes('"id":'));
    const asked = [
      [listenMethod, subscribing(["a"])],
      ["tools/call", { name: "ownmcp_event_read", arguments: { account: "a", after: "x" } }],
      ["tools/call", { name: "ownmcp_feed_snapshot", arguments: { account: "a" } }],
    ] as const;
    for (const [at, request] of asked.entries()) {
      await duplex.write(new TextEncoder().encode(requestLines(request).replace(/"id":\d+/u, `"id":${100 + at}`)));
      await reached(() => answers().length > at);
    }
    expect(answers().map((line) => line.includes("AssistantOutdated"))).toEqual([true, true, true]);
  }, 60_000);
});
