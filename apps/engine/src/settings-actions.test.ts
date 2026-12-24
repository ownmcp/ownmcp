import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { actions, wholeWrite } from "@ownmcp/actions/registry";
import { type CatalogError, errorMeta } from "@ownmcp/contracts/errors";
import type { Grant } from "@ownmcp/contracts/grant";
import type { Rule } from "@ownmcp/contracts/schedule";
import { ActivityPage, type ScheduleChange } from "@ownmcp/contracts/settings";
import { type Front, serveConnection } from "@ownmcp/front/server";
import type { Actor } from "@ownmcp/core/schedule-store";
import { scopeOf } from "@ownmcp/core/grant";
import { Effect, Fiber, Layer, Option, Result, Schema } from "effect";
import { RpcClient, RpcServer } from "effect/rpc";
import { scratch } from "../test/harness.ts";
import { classMaximum, withStores } from "../test/settings-stores.ts";
import { actionTools, layerActions } from "./actions.ts";
import { Accounts, type AdmissionServices, PlatformTools, WriteJournal } from "./admission.ts";
import { accountsOf } from "../test/admission-seams.ts";
import { regranted } from "../test/grants.ts";
import { actingAs, layerProfiles, Principal, Profiles } from "./profiles.ts";
import { type Duplex, endMarker, openSession } from "./session.ts";
import { type Settings, SettingsStores, type Stores } from "./settings.ts";
import { makeToolbox } from "./tools.ts";

const message = { key: "class", name: "message" } as const;

const frame = (message: object) => new TextEncoder().encode(`${JSON.stringify(message)}\n`);

const requestMeta = { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientInfo": { name: "test", version: "1.0.0" }, "io.modelcontextprotocol/clientCapabilities": {} };

const ErrorMeta = Schema.Struct({ class: Schema.String, details: Schema.optionalKey(Schema.Struct({ paths: Schema.Array(Schema.String), read: Schema.optionalKey(Schema.String) })) });

const Reply = Schema.Struct({ id: Schema.optionalKey(Schema.Union([Schema.Number, Schema.String])), result: Schema.optionalKey(Schema.Struct({ _meta: Schema.optionalKey(Schema.Struct({ [errorMeta]: Schema.optionalKey(ErrorMeta) })) })) });

const grantOf = (profile: string, defaultLevel: "read" | "readWrite"): Grant => ({ principal: { entry: "stdio", profile }, selection: { kind: "allAccounts", defaultLevel }, newTools: "level", known: [], entries: [] });

const seams = Layer.mergeAll(
  accountsOf([{ kind: "account", account: "a1", integration: "site" }]),
  Layer.succeed(PlatformTools)({ current: Effect.succeed([]) }),
  Layer.succeed(WriteJournal)({ resolve: () => Effect.succeed(Option.none()), find: () => Effect.succeed(Option.none()), list: () => Effect.succeed([]), renewedAt: Effect.succeed(undefined) }),
);

const outcome = <A, E extends { readonly _tag: string }>(result: Result.Result<A, E>) => Result.match(result, { onFailure: (error): A | string => error._tag, onSuccess: (value): A | string => value });

const connected = Effect.gen(function* () {
  const onRequest = yield* wholeWrite(actions);
  const { client, write } = yield* RpcClient.makeNoSerialization(actions, { onFromClient: ({ message }): Effect.Effect<void> => server.write(0, message, { onRequest }) });
  const server = yield* RpcServer.makeNoSerialization(actions, { onFromServer: write });
  return client;
});

type Client = Effect.Success<typeof connected>;

interface Served {
  readonly profiles?: ReadonlyArray<string>;
  readonly afterActivity?: Effect.Effect<unknown, CatalogError>;
}

const served = <A, E>(program: (client: Client, stores: Stores) => Effect.Effect<A, E, AdmissionServices>, { profiles: ids = ["default"], afterActivity = Effect.void }: Served = {}) => {
  const directory = scratch("settings-actions");
  const profiles = path.join(directory, "profiles.json");
  fs.writeFileSync(profiles, JSON.stringify({ profiles: ids.map((id) => ({ id, desktopControl: true })) }));
  return Effect.runPromise(
    withStores(path.join(directory, "settings.sqlite"), (stores, settings) =>
      Effect.scoped(
        Effect.gen(function* () {
          const held = yield* Profiles;
          const activity: Settings["activity"] = (request, reader) => Effect.tap(settings.activity(request, reader), () => Effect.orDie(Effect.provideService(afterActivity, Profiles, held)));
          return yield* Effect.provideService(
            Effect.flatMap(connected, (client) => program(client, stores)),
            SettingsStores,
            { ...settings, activity },
          );
        }),
      ).pipe(Effect.provide(Layer.mergeAll(layerActions.pipe(Layer.provide(seams)), layerProfiles(profiles).pipe(Layer.provide(seams)), seams))),
    ),
  );
};

const mcp = (name: string, input: Schema.Json, profile = "default") =>
  Effect.flatMap(actionTools, (tools) => {
    const tool = tools.find((held) => held.definition.name === name);
    if (tool === undefined) return Effect.die(new Error(`No MCP tool is named ${name}.`));
    return Effect.result(Effect.map(tool.run(input), ({ value }) => value).pipe(Effect.provideService(Principal, actingAs(profile))));
  });

const Applied = Schema.Struct({ status: Schema.String });

const revisionOf = (stores: Stores) => Effect.map(stores.limits.show({ account: "a1", ...message }), ({ revision }) => revision);

type Holds<T extends true> = T;
type Scoped<T> = [T] extends [Parameters<typeof scopeOf>[0]] ? true : false;

export type TheSettingsActorIsNoPrincipalOfAScope = Holds<Scoped<Actor> extends false ? true : false>;

describe("settings setters", () => {
  test("P6: the owner's limit set is audited with the local actor label", async () => {
    const receipts = await served((client, stores) =>
      Effect.gen(function* () {
        const expectedRevision = yield* revisionOf(stores);
        yield* client["limit set"]({ account: "a1", ...message, limit: 10, expectedRevision });
        return (yield* stores.limits.receipts("a1")).map(({ principal, entry }) => ({ principal, entry }));
      }),
    );
    expect(receipts).toEqual([{ principal: "local-user", entry: "local" }]);
  });
  test("a stdio client sets a limit with desktop control and readWrite on the held account, gets GrantDenied for read, an unheld account or the group off, and the owner sets it from the command line", async () => {
    const seen = await served((_client, stores) =>
      Effect.gen(function* () {
        const profiles = yield* Profiles;
        const set = (account: string, limit: number) =>
          Effect.flatMap(revisionOf(stores), (expectedRevision) => Effect.map(mcp("ownmcp_limit_set", { account, ...message, limit, expectedRevision }), (result) => (Result.isFailure(result) ? result.failure._tag : Schema.decodeUnknownSync(Applied)(result.success).status)));
        yield* regranted(grantOf("default", "readWrite"));
        const granted = yield* set("a1", 8);
        const foreign = yield* set("a2", 9);
        yield* regranted(grantOf("default", "read"));
        const reading = yield* set("a1", 9);
        yield* regranted(grantOf("default", "readWrite"));
        yield* profiles.setGroup("default", false);
        const groupOff = yield* set("a1", 9);
        const receipts = yield* stores.limits.receipts("a1");
        return {
          granted,
          refused: [foreign, reading, groupOff],
          stored: (yield* stores.limits.show({ account: "a1", ...message })).limit,
          receipts: receipts.map(({ principal, entry }) => `${principal} ${entry}`),
        };
      }),
    );
    const owner = await served((client, stores) =>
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
    const seen = await served((client, stores) =>
      Effect.gen(function* () {
        yield* regranted(grantOf("default", "readWrite"));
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
    const seen = await served((client, stores) =>
      Effect.gen(function* () {
        yield* regranted(grantOf("default", "readWrite"));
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

  test("an MCP call of a setter without expectedRevision returns InputInvalid at that path with the show read through the front and dispatches nothing, and a wrong type returns no read", async () => {
    const toolbox = await Effect.runPromise(Effect.provide(Effect.flatMap(actionTools, (tools) => makeToolbox({ tools })), seams));
    let dispatched = 0;
    const front: Front = {
      identity: { name: "test", version: "1.0.0" },
      catalog: toolbox.catalog,
      dispatcher: {
        dispatch: (call) => {
          dispatched += 1;
          return Effect.provideService(toolbox.dispatcher.dispatch(call), Principal, actingAs("default"));
        },
      },
    };
    const calls = [
      { name: "ownmcp_schedule_off", arguments: { account: "a1" } },
      { name: "ownmcp_schedule_set", arguments: { account: "a1", ruleId: "r1", rule: { weekdays: ["monday"], start: "09:00", end: "16:00", zone: "Europe/Berlin", interval: 1, anchor: "2027-01-04" } } },
      { name: "ownmcp_limit_set", arguments: { account: "a1", ...message, limit: 8 } },
      { name: "ownmcp_limit_set", arguments: { account: "a1", ...message, limit: "8", expectedRevision: "x" } },
    ];
    const received: Array<Uint8Array> = [];
    const destroyed = Promise.withResolvers<void>();
    const frames = [frame({ jsonrpc: "2.0", id: 1, method: "server/discover", params: { _meta: requestMeta } }), ...calls.map((params, index) => frame({ jsonrpc: "2.0", id: index + 2, method: "tools/call", params: { ...params, _meta: requestMeta } }))];
    let closeInput = () => {};
    const duplex: Duplex = {
      readable: new ReadableStream<Uint8Array>({
        start: (controller) => {
          for (const chunk of [...frames, Uint8Array.of(endMarker)]) controller.enqueue(chunk);
          closeInput = () => controller.close();
        },
      }),
      write: async (chunk) => {
        if (chunk.includes(endMarker)) closeInput();
        received.push(chunk.slice());
      },
      destroy: () => destroyed.resolve(),
    };
    const fiber = Effect.runFork(serveConnection(front, openSession(duplex, 600).streams));
    await destroyed.promise;
    await Effect.runPromise(Fiber.interrupt(fiber));
    const replies = new TextDecoder()
      .decode(Uint8Array.from(received.flatMap((chunk) => [...chunk])))
      .split("\n")
      .filter((line) => line.startsWith("{"))
      .map((line) => Schema.decodeUnknownSync(Reply)(JSON.parse(line)));
    const errors = [2, 3, 4, 5].map((id) => replies.find((reply) => reply.id === id)?.result?._meta?.[errorMeta]);
    expect({ errors: errors.map((error) => (error === undefined ? null : [error.class, error.details?.paths.includes("/expectedRevision") ?? false, error.details?.read ?? null])), dispatched }).toEqual({
      errors: [
        ["InputInvalid", true, "schedule show"],
        ["InputInvalid", true, "schedule show"],
        ["InputInvalid", true, "limit show"],
        ["InputInvalid", false, null],
      ],
      dispatched: 0,
    });
  });

  test("an applied limit set and a restore without a value return the committed limit, and an applied replacement, rule edit, rule restore and off return what schedule show then reads", async () => {
    const rule: typeof Rule.Encoded = { weekdays: ["monday"], start: "09:00", end: "16:00", zone: "Europe/Berlin", interval: 1, anchor: "2027-01-04" };
    const seen = await served((client, stores) =>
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

const pageOf = Schema.decodeUnknownSync(Schema.toCodecJson(ActivityPage));

const paged = (result: Result.Result<unknown, CatalogError>) => Result.match(result, { onFailure: (error) => (error._tag === "InputInvalid" ? `InputInvalid ${error.paths?.join()}` : error._tag), onSuccess: (value) => pageOf(value).changes.length });

describe("activity list", () => {
  test("the owner and an assistant with desktop control read the same changes, and only the owner reads the profile of another assistant, also of one called local-user", async () => {
    const profiles = ["default", "local-user"];
    const seen = await served(
      (client, stores) =>
        Effect.gen(function* () {
          for (const profile of profiles) yield* regranted(grantOf(profile, "readWrite"));
          const set = (limit: number, profile?: string) =>
            Effect.flatMap(revisionOf(stores), (expectedRevision) => {
              const input = { account: "a1", ...message, limit, expectedRevision };
              return profile === undefined ? Effect.asVoid(client["limit set"](input)) : Effect.asVoid(mcp("ownmcp_limit_set", input, profile));
            });
          yield* set(7);
          yield* set(8, "default");
          yield* set(9, "local-user");
          const owner = yield* client["activity list"]({ account: "a1" });
          const assistant = pageOf(Result.getOrThrow(yield* mcp("ownmcp_activity_list", { account: "a1" })));
          return { owner, assistant };
        }),
      { profiles },
    );
    expect(seen.owner.changes.map(({ by }) => by)).toEqual([{ kind: "assistant", profile: "local-user" }, { kind: "assistant", profile: "default" }, { kind: "owner" }]);
    expect(seen.assistant.changes.map(({ by }) => by)).toEqual([{ kind: "otherAssistant" }, { kind: "assistant", profile: "default" }, { kind: "owner" }]);
    const unnamed = (page: typeof seen.owner) => page.changes.map(({ by: _, ...change }) => change);
    expect(unnamed(seen.assistant)).toEqual(unnamed(seen.owner));
    expect(seen.owner.changes.map((change) => ("values" in change ? [change.values, change.isHead] : change.history))).toEqual([
      [{ before: 8, after: 9 }, true],
      [{ before: 7, after: 8 }, false],
      [{ before: 6, after: 7 }, false],
    ]);
  });

  test("a page has 20 changes when limit is absent, and a limit of 0 or 101 is invalid", async () => {
    const seen = await served((client, stores) =>
      Effect.gen(function* () {
        yield* regranted(grantOf("default", "readWrite"));
        for (let change = 0; change < 21; change += 1) yield* client["limit set"]({ account: "a1", ...message, limit: 7 + (change % 2), expectedRevision: yield* revisionOf(stores) });
        const page = yield* client["activity list"]({ account: "a1" });
        const rest = yield* client["activity list"]({ account: "a1", limit: 100, cursor: page.cursor ?? "" });
        return { page: page.changes.length, rest: rest.changes.length, end: rest.cursor };
      }),
    );
    expect(seen).toEqual({ page: 20, rest: 1, end: null });
    const valid = Schema.is(actions.requests.get("activity list")?.payloadSchema ?? Schema.Never);
    expect([0, 1, 100, 101].map((limit) => valid({ account: "a1", limit }))).toEqual([false, true, true, false]);
  });

  test("an assistant that loses the account between two pages gets GrantDenied for its own cursor, a foreign and a damaged one", async () => {
    const seen = await served((client, stores) =>
      Effect.gen(function* () {
        yield* regranted(grantOf("default", "readWrite"));
        for (const limit of [7, 8]) yield* client["limit set"]({ account: "a1", ...message, limit, expectedRevision: yield* revisionOf(stores) });
        const list = (cursor?: string, account = "a1") => mcp("ownmcp_activity_list", { account, limit: 1, ...(cursor === undefined ? {} : { cursor }) });
        const own = pageOf(Result.getOrThrow(yield* list())).cursor ?? "";
        const foreign = (yield* client["activity list"]({ account: "a1", limit: 1 })).cursor ?? "";
        const granted = [paged(yield* list(own)), paged(yield* list(foreign)), paged(yield* list("damaged"))];
        yield* regranted(grantOf("default", "read"));
        const reduced = yield* Effect.forEach([own, foreign, "damaged", undefined], (cursor) => list(cursor));
        const absent = yield* list(own, "a2");
        return { granted, reduced, absent };
      }),
    );
    expect(seen.granted).toEqual([1, "InputInvalid /cursor", "InputInvalid /cursor"]);
    expect([...seen.reduced, seen.absent]).toEqual(Array(5).fill(Result.fail({ _tag: "GrantDenied" })));
  });

  test("an assistant that loses the account while its page is read gets GrantDenied and no change", async () => {
    const afterActivity = regranted(grantOf("default", "read"));
    const seen = await served(
      (client, stores) =>
        Effect.gen(function* () {
          yield* regranted(grantOf("default", "readWrite"));
          yield* client["limit set"]({ account: "a1", ...message, limit: 7, expectedRevision: yield* revisionOf(stores) });
          return yield* mcp("ownmcp_activity_list", { account: "a1" });
        }),
      { afterActivity },
    );
    expect(seen).toEqual(Result.fail({ _tag: "GrantDenied" }));
  });
});
