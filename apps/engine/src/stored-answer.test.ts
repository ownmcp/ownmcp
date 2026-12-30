import { afterEach, describe, expect, test } from "bun:test";
import { GrantAccess } from "@ownmcp.dev/contracts/grant";
import { Attribution } from "@ownmcp.dev/contracts/result";
import type { CompiledRecipe } from "@ownmcp.dev/format/document";
import { answerDigest } from "@ownmcp.dev/format/registry";
import { Effect, Schema } from "effect";
import { siteRecipeWith } from "../test/edited-recipe.ts";
import { noEdit } from "../test/grants.ts";
import { scratch } from "../test/harness.ts";
import { callAction, fixtureRecipe, fixtureSite, integration, json, scriptedLease, storeRows } from "../test/platform-engine.ts";
import { changesOf } from "../test/recipe-changes.ts";
import { assistantAt, closeAll, enrolmentWith, grantedIn, joinedIn, startedOn } from "../test/registered-accounts.ts";
import { stdio } from "./profiles.ts";

afterEach(closeAll);

const { operations, entities = {} } = fixtureRecipe.document;

const decodeAccess = Schema.decodeUnknownSync(GrantAccess);

const decodeObserved = Schema.decodeUnknownSync(Schema.Struct({ "ownmcp/observation": Schema.Struct({ source: Schema.String, attribution: Attribution }) }));

const unknownTool = -32602;

const closedText = "Closed text";

const sentAt = "2026-01-01T10:01:00.000Z";

const siteOf = () =>
  fixtureSite(({ operation, account, url }) => {
    const { pathname, searchParams } = new URL(url);
    const parts = pathname.split("/");
    const message = (conversation: string) => ({ id: `${conversation}-m1`, text: closedText, sentAt, author: { id: "p-1", name: "Pat" }, direction: "in" });
    const id = parts[3] ?? "";
    if (operation === "getConversation" || operation === "getTitle") return json(200, { account, conversation: { id, title: `${searchParams.get("locale") ?? "Title"} of ${id}`, messages: [message(id)] } });
    if (operation === "listMessages") return json(200, { account, messages: [message(id)], next: null, end: true });
    if (operation === "listParts") return json(200, { account, messages: [message(id)], next: null, end: true });
    if (operation === "getPart") return json(200, { account, messages: { id, sentAt } });
    return operation === "getTime" ? json(200, { account, messageId: id, sentAt }) : undefined;
  });

type Call = readonly [tool: string, input: Schema.JsonObject];

const engineOn = async (root: string, account: string, site: ReturnType<typeof siteOf>, recipe: CompiledRecipe) => {
  const changes = changesOf();
  const { lease } = scriptedLease(() => Effect.succeed(site.executor));
  const { target, stop } = await startedOn(root, enrolmentWith(lease, new Map([[integration, recipe]])), changes.follow);
  const { called, outcome } = await assistantAt(target);
  const counted = async <Answer>(asked: () => Promise<Answer>) => {
    const before = site.requests().length;
    const answer = await asked();
    return { answer, requests: site.requests().length - before };
  };
  const call = ([tool, input]: Call) => counted(() => outcome(tool, { account, ...input }));
  const observed = ([tool, input]: Call) => counted(async () => decodeObserved((await called(tool, { account, ...input })).result?.["_meta"])["ownmcp/observation"]);
  const turnOff = async (tool: string) => {
    const { grant, revision } = decodeAccess(await callAction(target, "client access", { principal: stdio("default") }));
    await callAction(target, "client grant", { grant: { ...grant, entries: grant.entries.map((entry) => ({ ...entry, exceptions: [tool] })) }, expectedRevision: revision, edit: noEdit });
  };
  return { ...changes, stop, call, observed, turnOff };
};

const worldOf = async (label: string) => {
  const root = scratch(`stored-answer-${label.replaceAll(/[^a-z0-9]+/gu, "-")}`);
  const [account = ""] = await joinedIn(root, 1);
  grantedIn(root, { [account]: "readWrite" });
  return { root, account, site: siteOf() };
};

type Moment = "at once" | "after a restart";

const moments: ReadonlyArray<Moment> = ["at once", "after a restart"];

const id = { type: "string" };

const titled = { type: "object", properties: { id, title: { type: "string" } }, required: ["id", "title"] };

const single = (operation: string) => ({ description: "Reads one thing.", task: { kind: "single", operation } });

const titleOf = (entity: string) => ({
  "operations.getTitle": { ...operations["getConversation"], rows: undefined, projection: { id: "#/conversation/id", title: "#/conversation/title" }, output: { schema: titled, entity } },
  "tools.get_title": single("getTitle"),
});

const time = {
  "operations.getTime": {
    ...operations["readReceipt"],
    cache: { maxAge: 60 },
    projection: { id: "#/messageId", sentAt: "#/sentAt" },
    output: { schema: { type: "object", properties: { id, sentAt: { type: "string" } }, required: ["id", "sentAt"] }, entity: "message" },
  },
  "tools.get_time": single("getTime"),
};

const part = { path: "/api/parts/{id}", input: { type: "object", properties: { id }, required: ["id"] }, request: { slots: { id: { from: "input", field: "id" } } } };

const parts = {
  "operations.listParts": { ...operations["listMessages"], ...part, evidence: { ...operations["listMessages"]?.evidence, filter: ["id"] } },
  "tools.list_parts": { description: "Lists the parts of one thing.", task: { kind: "listPaged", list: "listParts" } },
  "operations.getPart": { ...operations["readReceipt"], ...part, cache: { maxAge: 60 }, projection: "#/messages", output: time["operations.getTime"].output },
  "tools.get_part": single("getPart"),
};

const shut = { schema: { ...titled, additionalProperties: false }, entity: "conversation" };

const conversation: Call = ["get_conversation", { id: "c-1" }];

const messages: Call = ["list_messages", { conversation: "c-1" }];

const partsOf: Call = ["list_parts", { id: "c-1" }];

const titleAsked = { tool: "get_title", stored: "c-1", other: "c-2", answer: (key: string) => ({ id: key, title: `Title of ${key}` }) };

const timeAsked = { tool: "get_time", stored: "c-1-m1", other: "c-2-m1", answer: (key: string) => ({ id: key, sentAt }) };

const partAsked = { ...timeAsked, tool: "get_part" };

const twins = siteRecipeWith(titleOf("conversation"));

const shutTwins = siteRecipeWith({
  ...titleOf("conversation"),
  "operations.getTitle.output": shut,
  "operations.getConversation": { ...operations["getConversation"], rows: undefined, projection: { id: "#/conversation/id", title: "#/conversation/messages/0/text" }, output: shut },
});

const beside = siteRecipeWith(time);

const besideParts = siteRecipeWith(parts);

describe("a tool that is on beside one that the grant turned off reads the site and gets no closed text", () => {
  for (const { name, stores, asks, installed, next } of [
    { name: "when both send one request and it keeps the title alone", stores: conversation, asks: titleAsked, installed: twins, next: twins },
    { name: "when both send one request and fill one closed output schema", stores: conversation, asks: titleAsked, installed: shutTwins, next: shutTwins },
    { name: "when the other one lists the rows of its entity", stores: messages, asks: timeAsked, installed: beside, next: beside },
    { name: "when the other one lists its rows with the same request", stores: partsOf, asks: partAsked, installed: besideParts, next: besideParts },
    { name: "when a new version ends the cache of the other one", stores: conversation, asks: titleAsked, installed: fixtureRecipe, next: siteRecipeWith({ ...titleOf("conversation"), "operations.getConversation.cache": { maxAge: 0 } }) },
    {
      name: "when a new version gives the other one its own entity",
      stores: conversation,
      asks: titleAsked,
      installed: fixtureRecipe,
      next: siteRecipeWith({ ...titleOf("conversation"), "entities.fullConversation": { ...entities["conversation"], legacy: undefined }, "operations.getConversation.output.entity": "fullConversation" }),
    },
    { name: "when a new version lists the rows of its entity without evidence", stores: messages, asks: timeAsked, installed: fixtureRecipe, next: siteRecipeWith({ ...time, "operations.listMessages.evidence": undefined }) },
  ]) {
    test.each(moments)(`${name}, %s`, async (moment) => {
      const { root, account, site } = await worldOf(name);
      const first = await engineOn(root, account, site, installed);
      const stored = await first.call(stores);
      if (moment === "after a restart") await first.stop();
      else if (next !== installed) await first.replace(next);
      const engine = moment === "after a restart" ? await engineOn(root, account, site, next) : first;
      await engine.turnOff(stores[0]);
      const off = await engine.call(stores);
      const other = await engine.call([asks.tool, { id: asks.other }]);
      const served = await engine.call([asks.tool, { id: asks.stored }]);
      expect({ stored: JSON.stringify(stored.answer).includes(closedText), off, other, served }).toEqual({
        stored: true,
        off: { answer: unknownTool, requests: 0 },
        other: { answer: asks.answer(asks.other), requests: 1 },
        served: { answer: asks.answer(asks.stored), requests: 1 },
      });
    });
  }
});

const titleRead = { ...operations["getConversation"], rows: undefined, projection: { id: "#/conversation/id", title: "#/conversation/title" }, output: { schema: titled, entity: "conversation" } };

describe("the stored answer of a read", () => {
  test("in one language goes to no tool that asks for another, so each tool gets its own", async () => {
    const localized = (locale: string) => ({ ...titleRead, request: { ...titleRead.request, query: [{ name: "locale", value: locale }] } });
    const recipe = siteRecipeWith({ "operations.getConversation": localized("Title"), "operations.getTitle": localized("Titel"), "tools.get_title": single("getTitle") });
    const { root, account, site } = await worldOf("languages");
    const { call } = await engineOn(root, account, site, recipe);
    const german: Call = ["get_title", { id: "c-1" }];
    const seen = [];
    for (const asked of [conversation, conversation, german, german, conversation]) seen.push(await call(asked));
    const [english, deutsch] = [{ id: "c-1", title: "Title of c-1" }, { id: "c-1", title: "Titel of c-1" }];
    expect(seen).toEqual([
      { answer: english, requests: 1 },
      { answer: english, requests: 0 },
      { answer: deutsch, requests: 1 },
      { answer: deutsch, requests: 0 },
      { answer: english, requests: 1 },
    ]);
  });

  const renamedTool = { "tools.get_conversation": undefined, "tools.read_thread": single("getConversation") };
  const renamedOperation = { "operations.readThread": operations["getConversation"], "tools.get_conversation.task.operation": "readThread" };
  const described = { "tools.get_conversation.description": "Reads one conversation, described anew." };
  const longer = { "operations.getConversation.cache": { maxAge: 120 } };

  test.each<[string, Readonly<Record<string, unknown>>, string, Moment]>([
    ["the description of its tool", described, "get_conversation", "at once"],
    ["its maximum age", longer, "get_conversation", "at once"],
    ["the name of its tool", renamedTool, "read_thread", "at once"],
    ["the name of its operation", renamedOperation, "get_conversation", "at once"],
    ["its maximum age and the name of its tool", { ...longer, ...renamedTool }, "read_thread", "after a restart"],
  ])("answers a new version that changes %s, with no request", async (label, edits, tool, moment) => {
    const { root, account, site } = await worldOf(label);
    const next = siteRecipeWith(edits);
    const first = await engineOn(root, account, site, fixtureRecipe);
    const stored = await first.call(conversation);
    if (moment === "at once") await first.replace(next);
    else await first.stop();
    const engine = moment === "at once" ? first : await engineOn(root, account, site, next);
    expect({ stored: stored.requests, served: await engine.call([tool, { id: "c-1" }]) }).toEqual({ stored: 1, served: { answer: stored.answer, requests: 0 } });
  });

  test.each(moments)("goes to no new version that projects the reply another way, whose own answer serves its second call, %s", async (moment) => {
    const { root, account, site } = await worldOf("projection");
    const next = siteRecipeWith({ "operations.getConversation": titleRead });
    const first = await engineOn(root, account, site, fixtureRecipe);
    await first.call(conversation);
    if (moment === "at once") await first.replace(next);
    else await first.stop();
    const engine = moment === "at once" ? first : await engineOn(root, account, site, next);
    const answer = { id: "c-1", title: "Title of c-1" };
    expect([await engine.call(conversation), await engine.call(conversation)]).toEqual([
      { answer, requests: 1 },
      { answer, requests: 0 },
    ]);
  });

  test("names the author by the rule of a new version, as a fresh read does", async () => {
    const { root, account, site } = await worldOf("author");
    const by = (author: string) => siteRecipeWith({ "operations.getConversation": { ...operations["getConversation"], rows: undefined }, "entities.conversation.author": author });
    const engine = await engineOn(root, account, site, by("#/title"));
    const stored = await engine.observed(conversation);
    await engine.replace(by("#/id"));
    const seen = [stored, await engine.observed(conversation), await engine.observed(["get_conversation", { id: "c-1", fresh: true }])];
    const named = (id: string) => ({ author: { id, name: null } });
    expect(seen).toEqual([
      { answer: { source: "live", attribution: named("Title of c-1") }, requests: 1 },
      { answer: { source: "mirror", attribution: named("c-1") }, requests: 0 },
      { answer: { source: "live", attribution: named("c-1") }, requests: 1 },
    ]);
  });

  test("from a store without digests is absent, and the next read is stored with one", async () => {
    const { root, account, site } = await worldOf("undigested");
    const earlier = await engineOn(root, account, site, fixtureRecipe);
    const { answer } = await earlier.call(conversation);
    await earlier.stop();
    storeRows(root, account, "UPDATE entity SET digest = NULL");
    const engine = await engineOn(root, account, site, fixtureRecipe);
    expect([await engine.call(conversation), await engine.call(conversation)]).toEqual([
      { answer, requests: 1 },
      { answer, requests: 0 },
    ]);
  });

  test.each(moments)("from before its operation named rows is absent, and the next read is stored anew, %s", async (moment) => {
    const { root, account, site } = await worldOf("unnamed-rows");
    const first = await engineOn(root, account, site, siteRecipeWith({ "operations.getConversation.rows": undefined }));
    const { answer } = await first.call(conversation);
    if (moment === "at once") await first.replace(fixtureRecipe);
    else await first.stop();
    const engine = moment === "at once" ? first : await engineOn(root, account, site, fixtureRecipe);
    expect([await engine.call(conversation), await engine.call(conversation)]).toEqual([
      { answer, requests: 1 },
      { answer, requests: 0 },
    ]);
  });

  test("on a listed row carries the digest of its operation", async () => {
    const { root, account, site } = await worldOf("listed-digest");
    const engine = await engineOn(root, account, site, fixtureRecipe);
    await engine.call(messages);
    const listing = fixtureRecipe.operations.get("listMessages");
    if (listing === undefined) throw new Error("The fixture recipe declares no listMessages.");
    expect(storeRows(root, account, "SELECT digest FROM entity WHERE id = 'c-1-m1'")).toEqual([[answerDigest(fixtureRecipe, listing)]]);
  });

  test("on an entity whose rows a list keeps leaves the listed row, and its tool reads the site each time", async () => {
    const { root, account, site } = await worldOf("listed-row");
    const engine = await engineOn(root, account, site, beside);
    await engine.call(messages);
    const kept = () => storeRows(root, account, "SELECT class, text, scope, read_at FROM entity WHERE id = 'c-1-m1'");
    const listed = kept();
    const asked: Call = ["get_time", { id: "c-1-m1" }];
    const seen = [await engine.call(asked), await engine.call(asked)];
    const answer = { id: "c-1-m1", sentAt };
    expect({ listed, seen, after: kept() }).toEqual({
      listed: [["log", closedText, 'message{"conversation":"c-1"}', expect.any(Number)]],
      seen: [
        { answer, requests: 1 },
        { answer, requests: 1 },
      ],
      after: listed,
    });
  });
});
