import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Grant } from "@ownmcp.dev/contracts/grant";
import { type CompiledRecipe, validateRecipe } from "@ownmcp.dev/format/document";
import { endpoint } from "@ownmcp.dev/views/endpoint";
import { buildView, readLimit } from "@ownmcp.dev/views/view";
import { Effect, Result, type Schema, SubscriptionRef } from "effect";
import { enrolled, enrolmentOf, fixtureSite, grantOver, integration, json, mcpAt, platformAt, runDaemon, scriptedLease, seedAccounts, sourceWith, testEndpoint } from "./platform-engine.ts";

const directories: Array<string> = [];

const stops: Array<() => Promise<unknown>> = [];

afterEach(async () => {
  for (const stop of stops.splice(0).toReversed()) await stop();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

const made = () => {
  const directory = mkdtempSync(path.join(process.platform === "win32" ? tmpdir() : "/tmp", "ownmcp-views-"));
  directories.push(directory);
  return directory;
};

const document = JSON.parse(readFileSync(path.join(import.meta.dir, "..", "..", "..", "fixtures", "site", "recipe", "recipe.json"), "utf8"));

const compiled = (changed: object): CompiledRecipe => Result.getOrThrow(validateRecipe(new TextEncoder().encode(JSON.stringify(changed))));

const { views: _, ...withoutViews } = document;

const viewless = compiled(withoutViews);

const showing = (html: string, bindings: Readonly<Record<string, string>> = { title: "#/title" }) => compiled({ ...document, views: { conversation: { html, bindings } } });

const titled = showing("<p>{{ title }}</p>");

const broken = showing("<p>{{ title }}{{ again }}</p>", { title: "#/title", again: "#/title" });

const viewing = ["get_conversation", "read_conversation"];

const site = () =>
  fixtureSite((request) => {
    switch (request.operation) {
      case "findConversation":
        return json(200, { account: request.account, match: { id: "c-1" } });
      case "readConversation":
        return json(200, { account: request.account, conversation: { id: "c-1", title: "Found", messages: [] } });
      default:
        return undefined;
    }
  });

const grantOf = (profile: string, exceptions: ReadonlyArray<string> = []): Grant => ({
  principal: { entry: "stdio", profile },
  selection: { kind: "allAccounts", defaultLevel: "readWrite" },
  newTools: "level",
  known: [],
  entries: [{ kind: "account", account: "a", integration, level: "readWrite", exceptions }],
});

const engineWith = async (recipe: CompiledRecipe) => {
  const root = made();
  await seedAccounts(root);
  writeFileSync(path.join(root, "profiles.json"), JSON.stringify({ profiles: ["default", "local"].map((id) => ({ id, desktopControl: true })) }));
  const fixture = site();
  const source = sourceWith([enrolled("a")]);
  const { lease } = scriptedLease(() => Effect.succeed(fixture.executor));
  const recipes = new Map([[integration, recipe]]);
  const target = testEndpoint(made());
  const daemon = runDaemon(platformAt(root).place, target, undefined, enrolmentOf(source, lease, recipes));
  stops.push(daemon.stop);
  await daemon.announced;
  await grantOver(target, grantOf("default"), ["a"]);
  await grantOver(target, grantOf("local", viewing), ["a"]);
  const connected = async (profile: string) => {
    const client = await mcpAt(target, profile);
    stops.push(async () => client.close());
    return client;
  };
  const accounts = (names: ReadonlyArray<string>) => Effect.runPromise(SubscriptionRef.set(source, names.map((name) => enrolled(name))));
  const paused = (on: boolean) => Effect.runPromise(SubscriptionRef.set(source, [enrolled("a", on)]));
  const replace = async (next: CompiledRecipe) => {
    recipes.set(integration, next);
    await accounts([]);
    await accounts(["a"]);
  };
  return { target, connected, accounts, paused, replace, requests: fixture.requests, logs: daemon.logs };
};

type Client = Awaited<ReturnType<typeof mcpAt>>;

const until = async (reached: () => boolean) => {
  for (const started = performance.now(); !reached(); await Bun.sleep(5)) if (performance.now() - started > 10_000) throw new Error("Nothing arrived within 10 s.");
};

const isRecord = (value: unknown): value is { readonly [key: string]: unknown } => typeof value === "object" && value !== null;

const at = (value: unknown, ...keys: ReadonlyArray<string>): unknown => keys.reduce<unknown>((held, key) => (isRecord(held) ? held[key] : undefined), value);

const answerOf = async (client: Client, method: string, params: { readonly [key: string]: Schema.Json } = {}) => {
  const { result, error } = await client.request(method, params);
  return error === undefined ? { result } : { error };
};

const watching = async (client: Client) => {
  void client.request("subscriptions/listen", { notifications: { toolsListChanged: true, resourcesListChanged: true } });
  await until(() => client.notices().includes("notifications/subscriptions/acknowledged"));
};

const resourceView = async (client: Client, address: string) => ({
  discovery: await answerOf(client, "server/discover"),
  resources: await answerOf(client, "resources/list"),
  templates: await answerOf(client, "resources/templates/list"),
  read: await answerOf(client, "resources/read", { uri: address }),
});

const addressIn = async (client: Client) => {
  const address = at((await client.tools()).find(({ name }) => name === "get_conversation"), "_meta", "ui", "resourceUri");
  if (typeof address !== "string") throw new Error("get_conversation links to no view.");
  return address;
};

const urisIn = (listing: unknown) => {
  const listed = at(listing, "result", "resources");
  return Array.isArray(listed) ? listed.map((resource) => String(at(resource, "uri"))).toSorted() : [];
};

const resourceNotices = (client: Client) => client.notices().filter((method) => method === "notifications/resources/list_changed").length;

const viewArriving = async (recipe: CompiledRecipe, profile: string, address: string) => {
  const engine = await engineWith(recipe);
  await engine.accounts([]);
  const client = await engine.connected(profile);
  await watching(client);
  const before = await resourceView(client, address);
  await engine.accounts(["a"]);
  await until(() => client.changes() > 0);
  const after = await resourceView(client, address);
  const later = await resourceView(await engine.connected(profile), address);
  return { before, after, later, notices: client.notices() };
};

const boundHtml = (readBytes: number) => {
  const html = (padding: string) => `<p>${"{{ title }}".repeat(2_000)}${padding}</p>`;
  const bare = buildView({ recipe: document.id, template: html(""), css: "", bindings: { title: "#/title" } }, endpoint).readBytes;
  return html("a".repeat(readBytes - bare));
};

describe("the views of a recipe through the engine", () => {
  test("every write of the engine and of the recipe is callable by the model alone, and no read says so", async () => {
    const engine = await engineWith(titled);
    const tools = await (await engine.connected("default")).tools();
    const named = (write: boolean) => tools.filter((tool) => (at(tool, "annotations", "readOnlyHint") === false) === write);
    const marks = (write: boolean) => [...new Set(named(write).map((tool) => JSON.stringify(at(tool, "_meta", "ui", "visibility") ?? null)))];
    const names = named(true).map(({ name }) => name);
    expect({ writes: marks(true), reads: marks(false), provider: names.includes("send_message"), registry: names.includes("ownmcp_settings_set") }).toEqual({ writes: ['["model"]'], reads: ["null"], provider: true, registry: true });
  });

  test("a client without the tools of a view sees what it sees on a recipe without a view, also when the view arrives, and a client with them gets the view and one notice beside the address of the account and its own", async () => {
    const address = await addressIn(await (await engineWith(titled)).connected("default"));
    const hidden = await viewArriving(titled, "local", address);
    expect(hidden).toEqual(await viewArriving(viewless, "local", address));
    const shown = await viewArriving(titled, "default", address);
    expect({
      before: shown.before,
      discoveries: [shown.after.discovery, shown.later.discovery],
      after: { listed: urisIn(shown.after.resources), read: at(shown.after.read, "result", "contents", "0", "uri") },
      notices: shown.notices.filter((method) => method === "notifications/resources/list_changed").length,
    }).toEqual({ before: hidden.before, discoveries: [hidden.after.discovery, hidden.later.discovery], after: { listed: [address, "ownmcp://events/site/a"].toSorted(), read: address }, notices: 2 });
  });

  test("a grant that loses the tools of a view ends its reads on the open connection with one notice", async () => {
    const engine = await engineWith(titled);
    const client = await engine.connected("default");
    await watching(client);
    const address = await addressIn(client);
    const granted = at(await answerOf(client, "resources/read", { uri: address }), "result", "contents", "0", "uri");
    await grantOver(engine.target, grantOf("default", viewing), ["a"]);
    await until(() => resourceNotices(client) > 0);
    const refused = await answerOf(client, "resources/read", { uri: address });
    const absent = await answerOf(client, "resources/read", { uri: "ui://fixture-site/absent.html" });
    expect({ granted, refused, notices: resourceNotices(client) }).toEqual({
      granted: address,
      refused: JSON.parse(JSON.stringify(absent).replaceAll("ui://fixture-site/absent.html", address)),
      notices: 1,
    });
  });

  test("a read, its answer from the store and a found conversation carry the bound title as the card beside the whole result, with one request each", async () => {
    const engine = await engineWith(titled);
    const client = await engine.connected("default");
    const replies = [await client.called("get_conversation", { account: "a", id: "c-1" }), await client.called("get_conversation", { account: "a", id: "c-1" }), await client.called("read_conversation", { account: "a", with: "Pat" })];
    expect(replies.map(({ result }) => ({ title: at(result, "structuredContent", "title"), same: at(result, "content", "0", "text") === JSON.stringify(at(result, "structuredContent")), card: at(result, "_meta", "ownmcp/card"), source: at(result, "_meta", "ownmcp/observation", "source") }))).toEqual([
      { title: "Pat and a", same: true, card: { title: "Pat and a" }, source: "live" },
      { title: "Pat and a", same: true, card: { title: "Pat and a" }, source: "mirror" },
      { title: "Found", same: true, card: { title: "Found" }, source: "live" },
    ]);
    const requests = engine.requests();
    expect(["getConversation", "findConversation", "readConversation"].map((operation) => requests.filter((sent) => sent === operation).length)).toEqual([1, 1, 1]);
  });

  test("a refused read carries a sentence for a person beside the same text and error as without a view, and a refused write carries none", async () => {
    const refusals = async (recipe: CompiledRecipe) => {
      const client = await (await engineWith(recipe)).connected("default");
      const replies = [await client.called("get_conversation", { account: "a" }), await client.called("list_messages", { account: "a" }), await client.called("send_message", { account: "a" })];
      return replies.map(({ result }) => ({ content: at(result, "content"), error: at(result, "_meta", "ownmcp/error"), sentence: at(result, "_meta", "ownmcp/sentence") }));
    };
    const plain = await refusals(viewless);
    const [read, ...others] = plain;
    const sentence = "OwnMCP has no result to show here. Your assistant has the reason, so ask it what to do next.";
    expect(await refusals(titled)).toEqual([{ content: read?.content, error: read?.error, sentence }, ...others]);
    expect(plain.map(({ error, sentence }) => [at(error, "class"), sentence])).toEqual(Array.from({ length: 3 }, () => ["InputInvalid", undefined]));
  });

  test("a repaired and a changed view reach the tool in the running engine, and a broken one takes the link away", async () => {
    const engine = await engineWith(broken);
    const client = await engine.connected("default");
    const link = async () => {
      const tool = (await client.tools()).find(({ name }) => name === "get_conversation");
      return tool === undefined ? "no tool" : at(tool, "_meta", "ui", "resourceUri");
    };
    const links = [await link()];
    for (const next of [titled, showing("<h1>{{ title }}</h1>"), broken]) {
      const before = links.at(-1);
      await engine.replace(next);
      for (const started = performance.now(); ["no tool", before].includes(await link()); await Bun.sleep(10)) if (performance.now() - started > 10_000) throw new Error("The link stayed for 10 s.");
      const address = await link();
      links.push(typeof address === "string" ? at(await answerOf(client, "resources/read", { uri: address }), "result", "contents", "0", "uri") : address);
    }
    expect({ first: links[0], served: links.slice(1, 3).map((uri) => typeof uri), distinct: links[1] !== links[2], last: links[3] }).toEqual({ first: undefined, served: ["string", "string"], distinct: true, last: undefined });
  });

  test("a read that a new recipe turns into a write is listed and sent as a write in the running engine, also for a client that called the read", async () => {
    const engine = await engineWith(compiled({ ...withoutViews, tools: { ...document.tools, send_message: document.tools.whoami } }));
    const client = await engine.connected("default");
    const marked = async () => {
      const tool = (await client.tools()).find(({ name }) => name === "send_message");
      return { readOnly: at(tool, "annotations", "readOnlyHint"), visibility: at(tool, "_meta", "ui", "visibility") };
    };
    const before = await marked();
    await client.called("send_message", { account: "a" });
    await engine.replace(viewless);
    for (const started = performance.now(); (await marked()).readOnly !== false; await Bun.sleep(10)) if (performance.now() - started > 10_000) throw new Error("The tool stayed a read for 10 s.");
    const sent = await client.called("send_message", { account: "a", conversation: "c-1", text: "hi", intentId: "k1" });
    expect({ before, after: await marked(), sent: sent.result?.["structuredContent"], attempt: typeof at(sent, "result", "_meta", "ownmcp/attempt", "attemptId"), requests: engine.requests() }).toEqual({
      before: { readOnly: true, visibility: undefined },
      after: { readOnly: false, visibility: ["model"] },
      sent: { id: "c-1-m2" },
      attempt: "string",
      requests: ["session", "liveConversation", "composeToken", "sendMessage"],
    });
  });

  test("a view at the exact limit is served in one message within the relay's bound, and one byte more leaves the tool without a link, with one warning and its text", async () => {
    const full = await (await engineWith(showing(boundHtml(readLimit)))).connected("default");
    const read = await full.request("resources/read", { uri: await addressIn(full) });
    const contents = new TextEncoder().encode(JSON.stringify({ contents: read.result?.["contents"] })).byteLength;
    const line = new TextEncoder().encode(`${JSON.stringify(read)}\n`).byteLength;
    expect({ contents, fits: line > contents && line <= 1_048_576 }).toEqual({ contents: 1_044_480, fits: true });

    const engine = await engineWith(showing(boundHtml(readLimit + 1)));
    await engine.paused(true);
    await engine.paused(false);
    const client = await engine.connected("default");
    const tool = (await client.tools()).find(({ name }) => name === "get_conversation");
    const { result } = await client.called("get_conversation", { account: "a", id: "c-1" });
    expect({ linked: at(tool, "_meta", "ui"), card: at(result, "_meta", "ownmcp/card"), title: at(result, "structuredContent", "title"), warnings: engine.logs.filter((line) => line.includes("does not build")) }).toEqual({
      linked: undefined,
      card: undefined,
      title: "Pat and a",
      warnings: ["The view of conversation in the recipe of site does not build: size. Its tools answer with text."],
    });
  });
});
