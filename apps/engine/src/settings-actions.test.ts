import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { actions, wholeWrite } from "@ownmcp/actions/registry";
import type { CatalogError } from "@ownmcp/contracts/errors";
import type { Grant } from "@ownmcp/contracts/grant";
import type { Rule } from "@ownmcp/contracts/schedule";
import type { ScheduleChange } from "@ownmcp/contracts/settings";
import { Effect, Layer, Option, Result, type Schema } from "effect";
import { RpcClient, RpcServer } from "effect/rpc";
import { scratch } from "../test/harness.ts";
import { classMaximum, withStores } from "../test/settings-stores.ts";
import { actionTools, layerActions } from "./actions.ts";
import { Accounts, type AdmissionServices, PlatformTools, WriteJournal } from "./admission.ts";
import { layerProfiles, Principal, Profiles } from "./profiles.ts";
import { SettingsStores, type Stores } from "./settings-actions.ts";

const message = { key: "class", name: "message" } as const;

const grantOf = (profile: string, defaultLevel: "read" | "readWrite"): Grant => ({ principal: { entry: "stdio", profile }, selection: { kind: "allAccounts", defaultLevel }, tools: { kind: "all" }, entries: [] });

const seams = Layer.mergeAll(
  Layer.succeed(Accounts)({ current: Effect.succeed([{ account: "a1", integration: "site" }]) }),
  Layer.succeed(PlatformTools)({ current: Effect.succeed([]) }),
  Layer.succeed(WriteJournal)({ find: () => Effect.succeed(Option.none()) }),
);

const outcome = <A, E extends { readonly _tag: string }>(result: Result.Result<A, E>) => Result.match(result, { onFailure: (error): A | string => error._tag, onSuccess: (value): A | string => value });

const connected = Effect.gen(function* () {
  const onRequest = yield* wholeWrite(actions);
  const { client, write } = yield* RpcClient.makeNoSerialization(actions, { onFromClient: ({ message }): Effect.Effect<void> => server.write(0, message, { onRequest }) });
  const server = yield* RpcServer.makeNoSerialization(actions, { onFromServer: write });
  return client;
});

type Client = Effect.Success<typeof connected>;

const served = <A, E>(principal: Option.Option<string>, program: (client: Client, stores: Stores) => Effect.Effect<A, E, AdmissionServices>) => {
  const directory = scratch("settings-actions");
  const profiles = path.join(directory, "profiles.json");
  fs.writeFileSync(profiles, JSON.stringify({ profiles: [{ id: "default", desktopControl: true }] }));
  return Effect.runPromise(
    withStores(path.join(directory, "settings.sqlite"), (stores) =>
      Effect.scoped(Effect.flatMap(connected, (client) => program(client, stores))).pipe(
        Effect.provide(Layer.mergeAll(layerActions.pipe(Layer.provide(seams)), Layer.succeed(Principal)(principal), layerProfiles(profiles), Layer.succeed(SettingsStores)(Option.some(stores)), seams)),
      ),
    ),
  );
};

const mcp = (name: string, input: Schema.Json) =>
  Effect.flatMap(actionTools, (tools) => {
    const tool = tools.find((held) => held.definition.name === name);
    if (tool === undefined) return Effect.die(new Error(`No MCP tool is named ${name}.`));
    return Effect.result(tool.run(input));
  });

const revisionOf = (stores: Stores) => Effect.map(stores.limits.show({ account: "a1", ...message }), ({ revision }) => revision);

describe("settings setters", () => {
  test("a stdio client sets a limit with desktop control and readWrite on the held account, gets GrantDenied for read, an unheld account or the group off, and the owner sets it from the command line", async () => {
    const seen = await served(Option.some("default"), (client, stores) =>
      Effect.gen(function* () {
        const profiles = yield* Profiles;
        const set = (account: string, limit: number) => Effect.flatMap(revisionOf(stores), (expectedRevision) => Effect.map(Effect.result(client["limit set"]({ account, ...message, limit, expectedRevision })), outcome));
        yield* profiles.setGrant(grantOf("default", "readWrite"));
        const granted = yield* set("a1", 8);
        const foreign = yield* set("a2", 9);
        yield* profiles.setGrant(grantOf("default", "read"));
        const reading = yield* set("a1", 9);
        yield* profiles.setGrant(grantOf("default", "readWrite"));
        yield* profiles.setGroup("default", false);
        const groupOff = yield* set("a1", 9);
        const receipts = yield* stores.limits.receipts("a1");
        return {
          granted: typeof granted === "string" ? granted : granted.status,
          refused: [foreign, reading, groupOff],
          stored: (yield* stores.limits.show({ account: "a1", ...message })).limit,
          receipts: receipts.map(({ principal, entry }) => `${principal} ${entry}`),
        };
      }),
    );
    const owner = await served(Option.none(), (client, stores) =>
      Effect.gen(function* () {
        const set = (account: string) => Effect.flatMap(revisionOf(stores), (expectedRevision) => Effect.map(Effect.result(client["limit set"]({ account, ...message, limit: 10, expectedRevision })), outcome));
        const held = yield* set("a1");
        return { held: typeof held === "string" ? held : held.status, unknown: yield* set("a2"), receipts: (yield* stores.limits.receipts("a1")).map(({ principal, entry }) => `${principal} ${entry}`) };
      }),
    );
    expect({ seen, owner }).toEqual({
      seen: { granted: "applied", refused: ["GrantDenied", "GrantDenied", "GrantDenied"], stored: 8, receipts: ["default stdio"] },
      owner: { held: "applied", unknown: "InputInvalid", receipts: ["local-user local"] },
    });
  });

  test("a limit above the class maximum returns InputInvalid with the maximum on the command line and over MCP, and the stored limit stays", async () => {
    const seen = await served(Option.none(), (client, stores) =>
      Effect.gen(function* () {
        const expectedRevision = yield* revisionOf(stores);
        const above = { account: "a1", ...message, limit: classMaximum + 1, expectedRevision };
        const command = yield* Effect.result(client["limit set"](above));
        const tool = yield* mcp("ownmcp_limit_set", above);
        return { command: Result.isFailure(command) ? command.failure : command.success, tool: Result.isFailure(tool) ? tool.failure : tool.success, stored: yield* stores.limits.show({ account: "a1", ...message }), receipts: (yield* stores.limits.receipts("a1")).length };
      }),
    );
    const refused: CatalogError = { _tag: "InputInvalid", details: [{ origin: "core", text: `The limit ${classMaximum + 1} exceeds the maximum ${classMaximum} of this class.` }], paths: ["/limit"], read: "limit show" };
    expect({ command: seen.command, tool: seen.tool, stored: seen.stored.limit, receipts: seen.receipts }).toEqual({ command: refused, tool: refused, stored: 6, receipts: 0 });
  });

  test("schedule off keeps the rules, and an end before its start, an unknown zone, a numeric offset, an annotated zone, a changed separator and Factory in any case return InputInvalid and leave the schedule", async () => {
    const rule: typeof Rule.Encoded = { weekdays: ["monday"], start: "09:00", end: "16:00", zone: "Europe/Berlin", interval: 1, anchor: "2027-01-04" };
    const json = { weekdays: ["monday"], start: "09:00", end: "16:00", zone: "Europe/Berlin", interval: 1, anchor: "2027-01-04" };
    const seen = await served(Option.some("default"), (client, stores) =>
      Effect.gen(function* () {
        yield* (yield* Profiles).setGrant(grantOf("default", "readWrite"));
        const empty = yield* stores.schedule.show("a1");
        const replaced = yield* client["schedule set"]({ account: "a1", rules: [{ rule }, { rule: { ...rule, weekdays: ["wednesday"], start: "08:00", end: "18:00" } }], expectedRevision: empty.revision });
        const off = yield* client["schedule off"]({ account: "a1", expectedRevision: replaced.revision });
        const before = yield* stores.schedule.show("a1");
        const invalid = [{ start: "16:00", end: "09:00" }, { zone: "Mars/Olympus" }, { zone: "+02:00" }, { zone: "Europe/Berlin[u-ca=iso8601]" }, { zone: "Europe-Berlin" }, { zone: "Factory" }, { zone: "factory" }, { zone: "FACTORY" }];
        const answers = yield* Effect.forEach(invalid, (fields) => Effect.map(mcp("ownmcp_schedule_set", { account: "a1", ruleId: "r1", rule: { ...json, ...fields }, expectedRevision: before.rules[0]?.revision ?? "" }), (result) => (Result.isFailure(result) ? result.failure._tag : "accepted")));
        return { replaced: replaced.status, off: off.status, before, answers, after: yield* stores.schedule.show("a1") };
      }),
    );
    expect({ replaced: seen.replaced, off: seen.off, on: seen.before.on, rules: seen.before.rules.length, answers: seen.answers }).toEqual({ replaced: "applied", off: "applied", on: false, rules: 2, answers: Array(8).fill("InputInvalid") });
    expect(seen.after).toEqual(seen.before);
  });

  test("a setter call without expectedRevision returns InputInvalid at that path with the show read over MCP, and another invalid field returns no read", async () => {
    const rule = { weekdays: ["monday"], start: "09:00", end: "16:00", zone: "Europe/Berlin", interval: 1, anchor: "2027-01-04" };
    const seen = await served(Option.none(), () =>
      Effect.forEach(
        [
          mcp("ownmcp_schedule_off", { account: "a1" }),
          mcp("ownmcp_schedule_set", { account: "a1", ruleId: "r1", rule }),
          mcp("ownmcp_limit_set", { account: "a1", ...message, limit: 8 }),
          mcp("ownmcp_limit_set", { account: "a1", ...message, limit: "8", expectedRevision: "x" }),
        ],
        (answer) => Effect.map(answer, (result) => (Result.isFailure(result) && result.failure._tag === "InputInvalid" ? [result.failure.paths?.includes("/expectedRevision") ?? false, result.failure.read ?? null] : ["accepted", null])),
      ),
    );
    expect(seen).toEqual([
      [true, "schedule show"],
      [true, "schedule show"],
      [true, "limit show"],
      [false, null],
    ]);
  });

  test("an applied limit set and a restore without a value return the committed limit, and an applied replacement, rule edit, rule restore and off return what schedule show then reads", async () => {
    const rule: typeof Rule.Encoded = { weekdays: ["monday"], start: "09:00", end: "16:00", zone: "Europe/Berlin", interval: 1, anchor: "2027-01-04" };
    const seen = await served(Option.none(), (client, stores) =>
      Effect.gen(function* () {
        const set = yield* client["limit set"]({ account: "a1", ...message, limit: 9, expectedRevision: yield* revisionOf(stores) });
        const restored = yield* client["limit set"]({ account: "a1", ...message, reverses: set.status === "applied" ? set.receipt.change : "", expectedRevision: yield* revisionOf(stores) });
        const shownLimit = (yield* stores.limits.show({ account: "a1", ...message })).limit;
        const replaced = yield* client["schedule set"]({ account: "a1", rules: [{ rule }], expectedRevision: (yield* stores.schedule.show("a1")).revision });
        const afterReplace = yield* stores.schedule.show("a1");
        const first = afterReplace.rules[0];
        const edited = yield* client["schedule set"]({ account: "a1", ruleId: first?.id ?? "", rule: { ...rule, end: "17:00" }, expectedRevision: first?.revision ?? "" });
        const afterEdit = yield* stores.schedule.show("a1");
        const ruleRestored = yield* client["schedule set"]({ account: "a1", ruleId: first?.id ?? "", reverses: edited.status === "applied" ? edited.receipt.change : "", expectedRevision: afterEdit.rules[0]?.revision ?? "" });
        const afterRestore = yield* stores.schedule.show("a1");
        const off = yield* client["schedule off"]({ account: "a1", expectedRevision: afterRestore.revision });
        const afterOff = yield* stores.schedule.show("a1");
        const committed = (change: ScheduleChange) => (change.status !== "applied" ? null : "rule" in change ? change.rule : change.schedule);
        return {
          limits: [set, restored].map((change) => (change.status === "applied" ? change.limit : null)),
          shownLimit,
          schedules: [committed(replaced), committed(edited), committed(ruleRestored), committed(off)],
          shown: [afterReplace, afterEdit.rules[0] ?? null, afterRestore.rules[0] ?? null, afterOff],
          ends: [afterEdit.rules[0]?.rule.end, afterRestore.rules[0]?.rule.end],
        };
      }),
    );
    expect({ limits: seen.limits, shownLimit: seen.shownLimit, ends: seen.ends }).toEqual({ limits: [9, 6], shownLimit: 6, ends: ["17:00", "16:00"] });
    expect(seen.schedules).toEqual(seen.shown);
  });
});
