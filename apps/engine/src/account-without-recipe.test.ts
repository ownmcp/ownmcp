import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { AccountList, type Entry, type Grant, GrantAccess } from "@ownmcp.dev/contracts/grant";
import { Rule } from "@ownmcp.dev/contracts/schedule";
import { type Executor, ReplyLost } from "@ownmcp.dev/core/executor";
import { Effect, Schema } from "effect";
import { scratch } from "../test/harness.ts";
import { actionOver, callAction, fixtureSite, integration } from "../test/platform-engine.ts";
import { answerOf, assistantAt, closeAll, grantedIn, joinedIn, lostIntegration, startedAt, withLostIn } from "../test/registered-accounts.ts";
import { freshSelector, registryFile } from "./account-registry.ts";
import { mirrorLayout } from "./mirror-layout.ts";
import { journalFile } from "./platform.ts";
import { stdio } from "./profiles.ts";

afterEach(closeAll);

const decodeList = Schema.decodeUnknownSync(AccountList);

const decodeAccess = Schema.decodeUnknownSync(GrantAccess);

const rule = Schema.decodeUnknownSync(Rule)({ weekdays: ["monday"], start: "09:00", end: "17:00", zone: "Etc/UTC", interval: 1, anchor: "2026-01-05" });

const started = async (label: string) => {
  const root = scratch(`without-recipe-${label}`);
  const { kept, lost } = await withLostIn(root);
  const { target, stateOf } = await startedAt(root, () => Effect.succeed(fixtureSite().executor));
  const access = async () => decodeAccess(await callAction(target, "client access", { principal: stdio("default") }));
  const saved = async (grant: Omit<Grant, "principal">) => {
    const { revision } = await access();
    return decodeAccess(await callAction(target, "client grant", { grant: { principal: stdio("default"), ...grant }, expectedRevision: revision, edit: { accepted: [], removed: [] } })).grant;
  };
  return { root, target, stateOf, kept, lost, access, saved, assistant: await assistantAt(target) };
};

const settingsOf = async (target: Awaited<ReturnType<typeof started>>["target"], account: string) => [
  await answerOf(actionOver(target, "limit show", { account })),
  await answerOf(actionOver(target, "limit set", { account, key: "day", limit: 5, expectedRevision: "r" })),
  await answerOf(actionOver(target, "schedule show", { account })),
  await answerOf(actionOver(target, "schedule set", { account, rules: [{ rule }], on: true, expectedRevision: "r" })),
  await answerOf(actionOver(target, "schedule off", { account, expectedRevision: "r" })),
];

const five = <A>(answer: A) => Array.from({ length: 5 }, () => answer);

describe("an account whose integration is not installed", () => {
  test("account list says so beside its state, to the owner and to an assistant, while it is active, paused and disconnected", async () => {
    const { target, kept, lost, assistant } = await started("list");
    const rows = (answer: unknown) => decodeList(answer).accounts.map(({ selector, label, state, integrationInstalled }) => [selector, label, state, integrationInstalled]);
    const listed = async () => ({ owner: rows(await callAction(target, "account list", {})), assistant: rows(await assistant.outcome("ownmcp_account_list", {})) });
    const active = await listed();
    await callAction(target, "account pause", { account: lost });
    const paused = await listed();
    await callAction(target, "account disconnect", { account: lost });
    const disconnected = await listed();
    const expected = (state: string) => {
      const both = [
        [lost, `${lostIntegration} 1`, state, false],
        [kept, "Fixture site 1", "active", true],
      ];
      return { owner: both, assistant: both };
    };
    expect({ active, paused, disconnected }).toEqual({ active: expected("active"), paused: expected("paused"), disconnected: expected("disconnected") });
  });

  test("its limits, its schedule and a tool call for it answer RecipeRemoved, and the other account keeps its limits, schedule and calls", async () => {
    const { target, kept, lost, assistant } = await started("settings");
    const owner = await settingsOf(target, lost);
    const asked = [await assistant.outcome("ownmcp_limit_show", { account: lost }), await assistant.outcome("ownmcp_schedule_off", { account: lost, expectedRevision: "r" })];
    const called = [await assistant.outcome("whoami", { account: lost }), await answerOf(actionOver(target, "tool call", { tool: "whoami", account: lost, input: {} }))];
    const other = [await answerOf(actionOver(target, "limit show", { account: kept })), await answerOf(actionOver(target, "schedule show", { account: kept })), await assistant.outcome("whoami", { account: kept })];
    await callAction(target, "account disconnect", { account: lost });
    const afterwards = await settingsOf(target, lost);
    expect({ owner, asked, called, other, afterwards }).toEqual({
      owner: five("RecipeRemoved"),
      asked: ["RecipeRemoved", "RecipeRemoved"],
      called: ["RecipeRemoved", "RecipeRemoved"],
      other: [expect.objectContaining({ account: kept }), expect.objectContaining({ account: kept }), { id: kept }],
      afterwards: ["RecipeRemoved", ...five(["InputInvalid", ["/account"]]).slice(1)],
    });
  });

  test("a snapshot and a read of its events answer RecipeRemoved to the owner and to an assistant, and the other account gives its snapshot", async () => {
    const { target, kept, lost, assistant } = await started("feed");
    const owner = [await answerOf(actionOver(target, "feed snapshot", { account: lost })), await answerOf(actionOver(target, "event read", { account: lost, after: "p1" }))];
    const asked = [await assistant.outcome("ownmcp_feed_snapshot", { account: lost }), await assistant.outcome("ownmcp_event_read", { account: lost, after: "p1" })];
    const other = [await answerOf(actionOver(target, "feed snapshot", { account: kept })), await assistant.outcome("ownmcp_feed_snapshot", { account: kept })];
    const removed = ["RecipeRemoved", "RecipeRemoved"];
    const whole = expect.objectContaining({ entities: [], notSearched: [], continuation: null });
    expect({ owner, asked, other }).toEqual({ owner: removed, asked: removed, other: [whole, whole] });
  });

  test("it pauses, resumes and disconnects, also a second time, and the other account stays active", async () => {
    const { target, stateOf, kept, lost } = await started("turns");
    const answers = [];
    for (const action of ["account pause", "account resume", "account disconnect", "account disconnect"] as const) answers.push([await answerOf(actionOver(target, action, { account: lost })), await stateOf(lost), await stateOf(kept)]);
    expect(answers).toEqual(["paused", "active", "disconnected", "disconnected"].map((state) => [{ account: lost, state }, state, "active"]));
  });

  test("a Save of the access of an assistant keeps its entry as it was, while it is active and disconnected", async () => {
    const { target, kept, lost, access, saved } = await started("grant");
    const keptEntry = (level: Entry["level"]): Entry => ({ kind: "account", account: kept, integration, level, exceptions: [] });
    const lostEntry: Entry = { kind: "account", account: lost, integration: lostIntegration, level: "read", exceptions: ["lost_tool"] };
    const named = (level: Entry["level"]): Omit<Grant, "principal"> => ({ selection: { kind: "namedAccounts" }, newTools: "level", known: [], entries: [keptEntry(level), lostEntry] });
    const open: Omit<Grant, "principal"> = { ...named("read"), selection: { kind: "allAccounts", defaultLevel: "readWrite" } };
    const active = [(await saved(named("read"))).entries, (await saved(open)).entries, (await saved(named("readWrite"))).entries];
    await callAction(target, "account disconnect", { account: lost });
    const disconnected = [(await saved(named("read"))).entries, (await saved(open)).entries, (await saved(named("readWrite"))).entries];
    const levels = (["read", "read", "readWrite"] as const).map((level) => [keptEntry(level), lostEntry]);
    expect({ active, disconnected, held: (await access()).grant.entries }).toEqual({ active: levels, disconnected: levels, held: [keptEntry("readWrite"), lostEntry] });
  });

  test("a tool call for it answers RecipeRemoved while it is active, paused and disconnected, and GrantDenied while it is deleted, to a client that cannot see it, and for an account that never existed", async () => {
    const { root, target, stateOf, kept, lost, saved, assistant } = await started("calls");
    const call = async (account: string) => [await answerOf(actionOver(target, "tool call", { tool: "whoami", account, input: {} })), await assistant.outcome("whoami", { account })];
    const told = async (): Promise<ReadonlyArray<unknown>> => [await stateOf(lost), ...(await call(lost))];
    const seen = [await told()];
    for (const action of ["account pause", "account disconnect"] as const) {
      await callAction(target, action, { account: lost });
      seen.push(await told());
    }
    const absent = await call(freshSelector());
    const entries: Grant["entries"] = [{ kind: "account", account: kept, integration, level: "readWrite", exceptions: [] }];
    await saved({ selection: { kind: "namedAccounts" }, newTools: "level", known: [], entries });
    const hidden = await call(lost);
    const stuck = `${mirrorLayout(root).fileOf(lost, "g1")}-journal`;
    mkdirSync(path.join(stuck, "inner"), { recursive: true });
    await callAction(target, "account delete-data", { account: lost, classes: ["mirror"] });
    const deleting = await told();
    rmSync(stuck, { recursive: true });
    await callAction(target, "account delete-data", { account: lost, classes: ["mirror"] });
    const erased = await told();
    expect({ seen, absent, hidden, deleting, erased }).toEqual({
      seen: ["active", "paused", "disconnected"].map((state) => [state, "RecipeRemoved", "RecipeRemoved"]),
      absent: ["GrantDenied", "GrantDenied"],
      hidden: ["RecipeRemoved", "GrantDenied"],
      deleting: ["deleting", "GrantDenied", "GrantDenied"],
      erased: [undefined, "GrantDenied", "GrantDenied"],
    });
  });
});

test("a tool call on an account names the store when the list of accounts cannot be read", async () => {
  const root = scratch("without-recipe-unread");
  const { lost } = await withLostIn(root);
  writeFileSync(registryFile(root), "no list");
  const { target } = await startedAt(root, () => Effect.succeed(fixtureSite().executor));
  expect(await answerOf(actionOver(target, "tool call", { tool: "whoami", account: lost, input: {} }))).toBe("StoreRefused");
});

describe("the writes of an account whose integration left", () => {
  const written = async (label: string) => {
    const root = scratch(`left-writes-${label}`);
    const [account = ""] = await joinedIn(root, 1);
    grantedIn(root, { [account]: "readWrite" });
    const site = fixtureSite();
    const fails = { reply: false };
    let arrived = 0;
    const executor: Executor = {
      ...site.executor,
      write: (request) =>
        Effect.suspend(() => {
          arrived += 1;
          return fails.reply ? Effect.fail(new ReplyLost({ operation: request.operation })) : site.executor.write(request);
        }),
    };
    const run = async (missing?: string) => {
      const { target, stop } = await startedAt(root, () => Effect.succeed(executor), undefined, missing);
      const { outcome } = await assistantAt(target);
      const shown = (answer: unknown) => (typeof answer === "object" && answer !== null && "state" in answer ? answer.state : answer);
      const asked = { tool: "send_message", account };
      return {
        stop,
        send: (intentId: string) => answerOf(actionOver(target, "tool call", { ...asked, input: { conversation: "c-1", text: `text of ${intentId}` }, intentId })),
        sendAsAssistant: (intentId: string) => outcome("send_message", { account, conversation: "c-1", text: `text of ${intentId}`, intentId }),
        byOwner: async (intentId: string) => ({ shown: shown(await answerOf(actionOver(target, "attempt show", { ...asked, intentId }))), listed: await answerOf(actionOver(target, "attempt list", asked)) }),
        byAssistant: async (intentId: string) => ({ shown: shown(await outcome("ownmcp_attempt_show", { ...asked, intentId })), listed: await outcome("ownmcp_attempt_list", asked) }),
        byId: async (attemptId: string) => shown(await outcome("ownmcp_attempt_show", { attemptId })),
      };
    };
    return { root, run, fails, arrived: () => arrived };
  };
  const decodeListed = Schema.decodeUnknownSync(Schema.Struct({ attempts: Schema.Array(Schema.Struct({ attemptId: Schema.String, state: Schema.String })) }));

  test("answer the assistant that sent them as before, by intent, by attempt id and as a list, and answer GrantDenied to the owner who sent none", async () => {
    const { run, fails } = await written("assistant");
    const first = await run();
    const sent = [await first.sendAsAssistant("i-1")];
    fails.reply = true;
    sent.push(await first.sendAsAssistant("i-2"));
    const before = [await first.byAssistant("i-1"), await first.byAssistant("i-2")];
    await first.stop();
    const second = await run(integration);
    const after = [await second.byAssistant("i-1"), await second.byAssistant("i-2")];
    const { attempts } = decodeListed(after[0]?.listed);
    const byId = [];
    for (const { attemptId, state } of attempts) byId.push([state, await second.byId(attemptId)]);
    expect({ sent, before: before.map(({ shown }) => shown), byId, owner: await second.byOwner("i-1") }).toEqual({
      sent: [{ id: "c-1-m2" }, "OutcomeUnknown"],
      before: ["committed", "maybe_committed"],
      byId: ["maybe_committed", "committed"].map((state) => [state, state]),
      owner: { shown: "GrantDenied", listed: "GrantDenied" },
    });
    expect(after).toEqual(before);
  });

  test("answer StoreMissing to the assistant that sent them when the file of the journal is gone", async () => {
    const { root, run } = await written("gone");
    const first = await run();
    await first.sendAsAssistant("i-1");
    await first.stop();
    rmSync(journalFile(root));
    const second = await run(integration);
    expect(await second.byAssistant("i-1")).toEqual({ shown: "StoreMissing", listed: "StoreMissing" });
  });

  test("a repeat of an unclear write answers RecipeRemoved, sends nothing and leaves its outcome unclear", async () => {
    const { run, fails, arrived } = await written("owner");
    const first = await run();
    fails.reply = true;
    const sent = await first.send("i-1");
    await first.stop();
    const second = await run(integration);
    const before = arrived();
    const repeated = await second.send("i-1");
    expect({ sent, repeated, requests: arrived() - before, afterwards: (await second.byOwner("i-1")).shown }).toEqual({ sent: "OutcomeUnknown", repeated: "RecipeRemoved", requests: 0, afterwards: "maybe_committed" });
  });
});
