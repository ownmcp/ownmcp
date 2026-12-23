import { describe, expect, test } from "bun:test";
import type { SessionReply, SessionRequest } from "@ownmcp/core/executor";
import { Effect, Result } from "effect";
import { type Disk, onDisk } from "../test/full-disk.ts";
import { scratch } from "../test/harness.ts";
import { actionOver, enrolled, enrolmentOf, errorClassOf, fixtureSite, grantOver, json, mcpAt, platformAt, runDaemon, scriptedLease, seedAccounts, sourceWith, testEndpoint, withJournal } from "../test/platform-engine.ts";
import { mirrorLayout } from "./daemon.ts";
import { journalFile } from "./platform.ts";

const account = "a";

const full = (store: string) => ({ _tag: "StorageFull", store, limit: "volume" }) as const;

const fullJournal = full("the device journal");

const unknown = { _tag: "OutcomeUnknown" };

type Moment = readonly [file: "journal" | "mirror", statement: string, time: number];

const running = async (disk: Disk, special?: (request: SessionRequest) => SessionReply | undefined) => {
  await seedAccounts(disk.root, [account]);
  const files = { journal: journalFile(disk.root), mirror: mirrorLayout(disk.root).fileOf(account, "g1") };
  let filling: { readonly moment: Moment; seen: number } | undefined;
  const site = fixtureSite(special);
  const executed = (file: string, text: string) => {
    if (filling === undefined || file !== files[filling.moment[0]] || !text.startsWith(filling.moment[1])) return;
    filling.seen += 1;
    if (filling.seen === filling.moment[2]) disk.fill();
  };
  const target = testEndpoint(scratch("full-endpoint"));
  const engine = runDaemon(platformAt(disk.root, { carrier: disk.carrier, executed }).place, target, undefined, enrolmentOf(sourceWith([enrolled(account)]), scriptedLease(() => Effect.succeed(site.executor)).lease));
  await engine.announced;
  const ask = async (name: string, input: unknown): Promise<unknown> => {
    const answer = await actionOver(target, name, input);
    return Result.isSuccess(answer) ? answer.success : answer.failure;
  };
  return { target, site, ask, stop: engine.stop, fillAt: (moment: Moment) => void (filling = { moment, seen: 0 }), claims: () => withJournal(disk.root, "retained", (journal) => Effect.map(journal.claims, (rows) => rows.map(({ operation, state, outcome }) => [operation, state, outcome]))) };
};

const transaction = "BEGIN IMMEDIATE";

const live = (id: string) => ({ result: { id }, observation: expect.objectContaining({ source: "live" }) });

describe("a disk that gets full during a read", () => {
  test.each<readonly [string, Moment, unknown, Array<string>]>([
    ["before the call is claimed", ["journal", transaction, 1], fullJournal, []],
    ["before the claim is handed over", ["journal", transaction, 2], fullJournal, []],
    ["before the request is counted", ["journal", transaction, 3], fullJournal, []],
    ["after the request", ["journal", transaction, 4], unknown, ["session"]],
  ])("%s, and the same read answers once there is space", (_, moment, answer, requests) =>
    onDisk("full-read", async (disk) => {
      const { site, ask, stop, fillAt } = await running(disk);
      const read = () => ask("tool call", { tool: "whoami", account, input: {} });
      fillAt(moment);
      const refused = await read();
      const sent = site.requests();
      disk.free();
      const after = await read();
      await stop();
      expect({ refused, sent, after, later: site.requests().slice(sent.length) }).toEqual({ refused: answer, sent: requests, after: live(account), later: ["session"] });
    }));

  test.each<readonly [string, string, unknown, Moment, SessionReply]>([
    ["between its two requests", "read_conversation", { with: "Pat" }, ["journal", transaction, 4], json(200, { account, match: { id: "c-1" } })],
    ["after the site asked for a pause", "whoami", {}, ["journal", "INSERT INTO cooldown", 1], { status: 429, headers: {}, body: "" }],
  ])("%s keeps the unknown outcome", (_, tool, input, moment, reply) =>
    onDisk("full-between", async (disk) => {
      const { site, ask, stop, fillAt } = await running(disk, () => reply);
      fillAt(moment);
      const answer = await ask("tool call", { tool, account, input });
      disk.free();
      await stop();
      expect({ answer, sent: site.requests().length }).toEqual({ answer: unknown, sent: 1 });
    }));

  test("while its answer is stored for later, still answers", () =>
    onDisk("full-stored", async (disk) => {
      const { site, ask, stop, fillAt } = await running(disk);
      fillAt(["mirror", transaction, 1]);
      const answer = await ask("tool call", { tool: "get_conversation", account, input: { id: "c-1" } });
      disk.free();
      await stop();
      expect({ answer, sent: site.requests() }).toEqual({ answer: { result: expect.objectContaining({ id: "c-1" }), observation: expect.objectContaining({ source: "live" }) }, sent: ["getConversation"] });
    }));
});

const sentOnce = { claims: [["sendMessage", "settled", "committed"]], later: [{ result: { id: "c-1-m2" }, attemptId: expect.any(String) }, { result: { duplicateOf: expect.any(String), outcome: "committed" } }], messages: 1 };

const neverKnown = { claims: [["sendMessage", "dispatched", null]], later: [unknown, unknown], messages: 1 };

describe("a disk that gets full during a write", () => {
  test.each<readonly [string, Moment, { readonly refused: unknown; readonly messages: number; readonly read: Array<string> }, typeof sentOnce | typeof neverKnown, SessionReply | undefined]>([
    ["before the call is claimed", ["journal", transaction, 1], { refused: fullJournal, messages: 0, read: [] }, sentOnce, undefined],
    ["before the first read is counted", ["journal", transaction, 2], { refused: fullJournal, messages: 0, read: [] }, sentOnce, undefined],
    ["before the second read is counted", ["journal", transaction, 3], { refused: fullJournal, messages: 0, read: ["liveConversation"] }, sentOnce, undefined],
    ["before the claim of a call whose first read failed is released", ["journal", transaction, 3], { refused: fullJournal, messages: 0, read: ["liveConversation"] }, sentOnce, json(500, {})],
    ["before the message is handed over", ["journal", transaction, 4], { refused: fullJournal, messages: 0, read: ["liveConversation", "composeToken"] }, sentOnce, undefined],
    ["after the message left", ["journal", transaction, 5], { refused: unknown, messages: 1, read: ["liveConversation", "composeToken"] }, neverKnown, undefined],
  ])("%s, answers alike on a second try, and the message leaves once under its intent", (_, moment, refused, outcome, firstReply) =>
    onDisk("full-write", async (disk) => {
      let replies = 0;
      const { site, ask, stop, fillAt, claims } = await running(disk, () => (replies++ === 0 ? firstReply : undefined));
      const send = () => ask("tool call", { tool: "send_message", account, input: { conversation: "c-1", text: "hi" }, intentId: "i-1" });
      fillAt(moment);
      const [first, second] = [await send(), await send()];
      const whileFull = { messages: site.mutations(), read: site.requests().filter((operation) => operation !== "sendMessage") };
      disk.free();
      const later = [await send(), await send()];
      await stop();
      expect({ first, second, whileFull, claims: await claims(), later, messages: site.mutations() }).toEqual({ first: refused.refused, second: refused.refused, whileFull: { messages: refused.messages, read: refused.read }, ...outcome });
    }));

  test("names the full disk to an assistant", () =>
    onDisk("full-assistant", async (disk) => {
      const { target, site, stop } = await running(disk);
      await grantOver(target, { principal: { entry: "stdio", profile: "default" }, selection: { kind: "allAccounts", defaultLevel: "readWrite" }, newTools: "level", known: [], entries: [] }, [account]);
      const client = await mcpAt(target, "default");
      disk.fill();
      const reply = await client.called("send_message", { account, conversation: "c-1", text: "hi", intentId: "i-1" });
      disk.free();
      client.close();
      await stop();
      expect({ error: errorClassOf(reply), sent: site.requests() }).toEqual({ error: "StorageFull", sent: [] });
    }));
});

describe("a change of the settings on a full disk", () => {
  const rule = { zone: "Etc/UTC", weekdays: ["monday"], start: "09:00", end: "17:00", interval: 1, anchor: "2027-01-04" };

  test.each<readonly [string, string, object]>([
    ["limit set", "limit show", { key: "day", limit: 5 }],
    ["schedule set", "schedule show", { rules: [{ rule }] }],
    ["schedule off", "schedule show", {}],
  ])("%s answers StorageFull, changes nothing and works once there is space", (action, show, change) =>
    onDisk("full-settings", async (disk) => {
      const { site, ask, stop } = await running(disk);
      const shown = async () => JSON.parse(JSON.stringify({ ...Object(await ask(show, { account })), from: null, until: null }));
      const revision = async () => {
        const { limits, revision } = await shown();
        return revision ?? limits.find(({ key }: { readonly key: string }) => key === "day").configured.revision;
      };
      if (action === "schedule off") await ask("schedule set", { account, rules: [{ rule }], on: true, expectedRevision: await revision() });
      const before = await shown();
      const request = { account, ...change, expectedRevision: await revision() };
      disk.fill();
      const refused = await ask(action, request);
      const whileFull = await shown();
      disk.free();
      const after = await ask(action, request);
      await stop();
      expect({ refused, whileFull, after, sent: site.requests() }).toEqual({ refused: full("the settings store"), whileFull: before, after: expect.objectContaining({ status: "applied" }), sent: [] });
    }));
});
