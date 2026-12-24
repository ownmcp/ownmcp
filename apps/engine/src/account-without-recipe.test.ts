import { afterEach, describe, expect, test } from "bun:test";
import { AccountList, type Entry, type Grant, GrantAccess } from "@ownmcp/contracts/grant";
import { Rule } from "@ownmcp/contracts/schedule";
import { Effect, Schema } from "effect";
import { scratch } from "../test/harness.ts";
import { actionOver, callAction, fixtureSite, integration } from "../test/platform-engine.ts";
import { answerOf, assistantAt, closeAll, lostIntegration, startedAt, withLostIn } from "../test/registered-accounts.ts";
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
  return { target, stateOf, kept, lost, access, saved, assistant: await assistantAt(target) };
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

  test("its limits and its schedule answer RecipeRemoved, a tool call for it answers GrantDenied, and the other account keeps its limits, schedule and calls", async () => {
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
      called: ["GrantDenied", "GrantDenied"],
      other: [expect.objectContaining({ account: kept }), expect.objectContaining({ account: kept }), { id: kept }],
      afterwards: ["RecipeRemoved", ...five(["InputInvalid", ["/account"]]).slice(1)],
    });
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
});
