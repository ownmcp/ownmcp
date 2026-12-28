import { afterEach, describe, expect, test } from "bun:test";
import { GrantAccess } from "@ownmcp/contracts/grant";
import type { CompiledRecipe } from "@ownmcp/format/document";
import { Effect, Schema } from "effect";
import { siteRecipeWith } from "../test/edited-recipe.ts";
import { noEdit } from "../test/grants.ts";
import { scratch } from "../test/harness.ts";
import { callAction, fixtureRecipe, fixtureSite, integration, json, scriptedLease } from "../test/platform-engine.ts";
import { changesOf } from "../test/recipe-changes.ts";
import { assistantAt, closeAll, enrolmentWith, grantedIn, joinedIn, startedOn } from "../test/registered-accounts.ts";
import { stdio } from "./profiles.ts";

afterEach(closeAll);

const { operations, entities = {} } = fixtureRecipe.document;

const decodeAccess = Schema.decodeUnknownSync(GrantAccess);

const unknownTool = -32602;

const closedText = "Closed text";

const sentAt = "2026-01-01T10:01:00.000Z";

const siteOf = () =>
  fixtureSite(({ operation, account, url }) => {
    const parts = new URL(url).pathname.split("/");
    const message = (conversation: string) => ({ id: `${conversation}-m1`, text: closedText, sentAt, author: { id: "p-1", name: "Pat" }, direction: "in" });
    const id = parts[3] ?? "";
    if (operation === "getConversation" || operation === "getTitle") return json(200, { account, conversation: { id, title: `Title of ${id}`, messages: [message(id)] } });
    if (operation === "listMessages") return json(200, { account, messages: [message(id)], next: null, end: true });
    return operation === "getTime" ? json(200, { account, messageId: id, sentAt }) : undefined;
  });

type Call = readonly [tool: string, input: Schema.JsonObject];

const engineOn = async (root: string, account: string, site: ReturnType<typeof siteOf>, recipe: CompiledRecipe) => {
  const changes = changesOf();
  const { lease } = scriptedLease(() => Effect.succeed(site.executor));
  const { target, stop } = await startedOn(root, enrolmentWith(lease, new Map([[integration, recipe]])), changes.follow);
  const { outcome } = await assistantAt(target);
  const call = async ([tool, input]: Call) => {
    const before = site.requests().length;
    const answer = await outcome(tool, { account, ...input });
    return { answer, requests: site.requests().length - before };
  };
  const turnOff = async (tool: string) => {
    const { grant, revision } = decodeAccess(await callAction(target, "client access", { principal: stdio("default") }));
    await callAction(target, "client grant", { grant: { ...grant, entries: grant.entries.map((entry) => ({ ...entry, exceptions: [tool] })) }, expectedRevision: revision, edit: noEdit });
  };
  return { ...changes, stop, call, turnOff };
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

const shut = { schema: { ...titled, additionalProperties: false }, entity: "conversation" };

const conversation: Call = ["get_conversation", { id: "c-1" }];

const messages: Call = ["list_messages", { conversation: "c-1" }];

const titleAsked = { tool: "get_title", stored: "c-1", other: "c-2", answer: (key: string) => ({ id: key, title: `Title of ${key}` }) };

const timeAsked = { tool: "get_time", stored: "c-1-m1", other: "c-2-m1", answer: (key: string) => ({ id: key, sentAt }) };

const twins = siteRecipeWith(titleOf("conversation"));

const shutTwins = siteRecipeWith({
  ...titleOf("conversation"),
  "operations.getTitle.output": shut,
  "operations.getConversation": { ...operations["getConversation"], rows: undefined, projection: { id: "#/conversation/id", title: "#/conversation/messages/0/text" }, output: shut },
});

const beside = siteRecipeWith(time);

describe("a tool that is on beside one that the grant turned off reads the site and gets no closed text", () => {
  for (const { name, stores, asks, installed, next } of [
    { name: "when both send one request and it keeps the title alone", stores: conversation, asks: titleAsked, installed: twins, next: twins },
    { name: "when both send one request and fill one closed output schema", stores: conversation, asks: titleAsked, installed: shutTwins, next: shutTwins },
    { name: "when the other one lists the rows of its entity", stores: messages, asks: timeAsked, installed: beside, next: beside },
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
