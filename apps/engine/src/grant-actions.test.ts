import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { actions, wholeWrite } from "@ownmcp/actions/registry";
import type { AttemptRecord, AttemptState } from "@ownmcp/contracts/attempt";
import type { CatalogError } from "@ownmcp/contracts/errors";
import type { Entry, Grant, GrantEdit, Level } from "@ownmcp/contracts/grant";
import { type CurrentTool, listed, type Resource, scopeOf } from "@ownmcp/core/grant";
import { DateTime, Effect, Layer, Option, Result } from "effect";
import { RpcClient, RpcServer } from "effect/rpc";
import { scratch } from "../test/harness.ts";
import { actionTools, layerActionsFor } from "./actions.ts";
import { accountsOf, layerNoAccounts, layerNoPlatform } from "../test/admission-seams.ts";
import { noEdit, regranted } from "../test/grants.ts";
import { Accounts, type AdmissionServices, PlatformTools, WriteJournal } from "./admission.ts";
import { type ActionCaller, actingAs, layerProfiles, owner, Principal, Profiles, stdio } from "./profiles.ts";
import { makeToolbox } from "./tools.ts";

const send: CurrentTool = { name: "site_message_send", effect: "write", integration: "site" };

const committedOf = (receipt: string) => ({ state: "committed" as const, receipt, value: { id: "m-1" }, continuation: { read: "site_messages_list", id: "m-1" } });

const committed: AttemptRecord = committedOf("r-1");

const settledAt = Date.parse("2026-12-10T09:00:00.000Z");

const found = { tool: send.name, record: committed, settledAt };

const stated = (profile: string, receipt = "r-1"): AttemptState => ({ ...committedOf(receipt), principal: { entry: "stdio", profile }, settledAt: DateTime.makeUnsafe(settledAt) });

const shown = (profile: string, receipt = "r-1") => ({ ...committedOf(receipt), principal: { entry: "stdio", profile }, settledAt: "2026-12-10T09:00:00.000Z" });

const grantOf = (profile: string, defaultLevel: "read" | "readWrite"): Grant => ({ principal: { entry: "stdio", profile }, selection: { kind: "allAccounts", defaultLevel }, newTools: "level", known: [], entries: [] });

const store = () => {
  const file = path.join(scratch("grant-actions"), "profiles.json");
  fs.writeFileSync(file, JSON.stringify({ profiles: [{ id: "default", desktopControl: true }, { id: "work", desktopControl: true }] }));
  return file;
};

const outcome = <A, E extends { readonly _tag: string }>(result: Result.Result<A, E>) => Result.match(result, { onFailure: (error): A | string => error._tag, onSuccess: (value): A | string => value });

const connected = Effect.gen(function* () {
  const onRequest = yield* wholeWrite(actions);
  const { client, write } = yield* RpcClient.makeNoSerialization(actions, { onFromClient: ({ message }): Effect.Effect<void> => server.write(0, message, { onRequest }) });
  const server = yield* RpcServer.makeNoSerialization(actions, { onFromServer: write });
  return client;
});

const served = <A, E>(file: string, principal: ActionCaller, seams: Layer.Layer<AdmissionServices>, program: (client: Effect.Success<typeof connected>) => Effect.Effect<A, E>) =>
  Effect.runPromise(Effect.scoped(Effect.flatMap(connected, program)).pipe(Effect.provide(Layer.mergeAll(layerActionsFor(principal).pipe(Layer.provide(seams)), layerProfiles(file).pipe(Layer.provide(seams))))));

describe("client grant", () => {
  test("writes a grant that a restart keeps, refuses an unknown profile at its field, and is no MCP tool", async () => {
    const file = store();
    const pathsOf = <A>(result: Result.Result<A, CatalogError>) => Result.match(result, { onFailure: (error) => (error._tag === "InputInvalid" ? error.paths : error._tag), onSuccess: () => "saved" });
    const answers = await served(file, owner, layerNoPlatform, (client) =>
      Effect.gen(function* () {
        const { revision } = yield* client["client access"]({ principal: stdio("work") });
        return {
          written: outcome(yield* Effect.result(Effect.map(client["client grant"]({ grant: grantOf("work", "readWrite"), expectedRevision: revision, edit: noEdit }), ({ grant }) => grant))),
          unknownRead: pathsOf(yield* Effect.result(client["client access"]({ principal: stdio("ghost") }))),
          unknownSave: pathsOf(yield* Effect.result(client["client grant"]({ grant: grantOf("ghost", "readWrite"), expectedRevision: revision, edit: noEdit }))),
        };
      }),
    );
    const reloaded = await Effect.runPromise(Effect.flatMap(Profiles, (profiles) => profiles.grant(stdio("work"))).pipe(Effect.provide(layerProfiles(file).pipe(Layer.provide(layerNoAccounts)))));
    const tools = await Effect.runPromise(Effect.provide(actionTools, layerNoPlatform));
    const listed = tools.map((tool) => tool.definition.name).filter((name) => name === "ownmcp_client_grant" || name === "ownmcp_client_access");
    expect({ ...answers, reloaded, listed }).toEqual({ written: grantOf("work", "readWrite"), unknownRead: ["/principal/profile"], unknownSave: ["/grant/principal/profile"], reloaded: grantOf("work", "readWrite"), listed: [] });
  });
});

describe("client grant against its revision", () => {
  const a1 = { kind: "account", account: "a1", integration: "site" } as const;
  const a2 = { kind: "account", account: "a2", integration: "site" } as const;
  const c1 = { kind: "connection", connection: "c1", integration: "site" } as const;
  const held = (resource: Resource, level: Level, exceptions: ReadonlyArray<string> = []): Entry => ({ ...resource, level, exceptions });
  const named = (entries: ReadonlyArray<Entry>): Grant => ({ principal: stdio("default"), selection: { kind: "namedAccounts" }, newTools: "level", known: [], entries });
  const seamsWith = (resources: ReadonlyArray<Resource>) =>
    Layer.mergeAll(
      accountsOf(resources),
      Layer.succeed(PlatformTools)({ current: Effect.succeed([send]) }),
      Layer.succeed(WriteJournal)({ find: () => Effect.succeed(Option.none()), resolve: () => Effect.succeed(Option.none()), list: () => Effect.succeed([]) }),
    );
  const savedFrom = (resources: ReadonlyArray<Resource>, saved: Grant, edited: Grant, edit: GrantEdit = noEdit) =>
    served(store(), owner, seamsWith(resources), (client) =>
      Effect.gen(function* () {
        yield* regranted(saved);
        const { revision } = yield* client["client access"]({ principal: stdio("default") });
        return (yield* client["client grant"]({ grant: edited, expectedRevision: revision, edit })).grant;
      }),
    );

  test("K2: a change of only the default gives each current account its saved level and no entry to an unselected connection", async () => {
    const saved = await savedFrom([a1, c1], grantOf("default", "readWrite"), grantOf("default", "read"));
    const names = (resources: ReadonlyArray<Resource>) => listed(saved, resources, [send]).map(({ name }) => name);
    expect({ entries: saved.entries, onConnection: names([c1]), onAccount: names([a1]) }).toEqual({ entries: [held(a1, "readWrite")], onConnection: [], onAccount: [send.name] });
  });

  test("K2: an exception change on a known name keeps every other entry as saved, those of a connection and of an absent account included", async () => {
    const absent = { kind: "account", account: "z9", integration: "site" } as const;
    const others = [held(a2, "read", ["site_messages_list"]), held(c1, "read"), { ...absent, level: "readWrite" as const, exceptions: [] }];
    const edited = named([held(a1, "readWrite", [send.name]), ...others]);
    expect(await savedFrom([a1, a2, c1], named([held(a1, "readWrite"), ...others]), edited)).toEqual(edited);
  });

  test("K2: No access on an entry without a removal keeps the entry and the named selection", async () => {
    const edited = named([held(a1, "none")]);
    expect(await savedFrom([a1], named([held(a1, "readWrite")]), edited)).toEqual(edited);
  });

  test("K2: a removal from named accounts keeps an account the payload leaves out without an entry", async () => {
    const a3 = { kind: "account", account: "a3", integration: "site" } as const;
    const edited = named([held(a1, "readWrite")]);
    expect(await savedFrom([a1, a2, a3], named([held(a1, "readWrite"), held(a2, "readWrite"), held(a3, "readWrite")]), edited, { accepted: [], removed: [a3] })).toEqual(edited);
  });

  test("K3: a Save gives an account that is not connected no entry, no higher level and no lifted exception, and stores its other edits", async () => {
    const a3 = { kind: "account", account: "a3", integration: "site" } as const;
    const saved = named([held(a1, "read"), held(a2, "read", ["site_messages_list"])]);
    const edited = named([held(a1, "readWrite"), held(a2, "readWrite"), held(a3, "readWrite")]);
    expect(await savedFrom([a1], saved, edited)).toEqual(named([held(a1, "readWrite"), held(a2, "read", ["site_messages_list"])]));
  });

  test("K3: a Save that lowers or removes an account that is not connected keeps the loss", async () => {
    const both = [held(a1, "readWrite"), held(a2, "readWrite")];
    const lowered = named([held(a1, "readWrite"), held(a2, "none")]);
    const all = { ...grantOf("default", "readWrite"), entries: both };
    const removed = await savedFrom([a1], all, { ...all, entries: [held(a1, "readWrite")] }, { accepted: [], removed: [a2] });
    expect({ lowered: await savedFrom([a1], named(both), lowered), removed }).toEqual({ lowered, removed: named([held(a1, "readWrite")]) });
  });

  test("K3: an account that is not connected keeps its No access when a Save for all accounts leaves it out", async () => {
    const all = grantOf("default", "readWrite");
    expect(await savedFrom([a1], { ...all, entries: [held(a2, "none")] }, { ...all, entries: [held(a1, "read")] })).toEqual({ ...all, entries: [held(a1, "read"), held(a2, "none")] });
  });

  test("K3: a lower level for new accounts gives an account that is not connected no entry above it", async () => {
    const shown = [held(a1, "readWrite"), held(a2, "readWrite")];
    const kept = [held(a1, "readWrite")];
    const lowered = async (edited: Grant) => await savedFrom([a1], grantOf("default", "readWrite"), { ...edited, entries: shown });
    expect({ none: await lowered(named([])), read: await lowered(grantOf("default", "read")) }).toEqual({ none: named(kept), read: { ...grantOf("default", "read"), entries: kept } });
  });

  test("K3: a Save for all accounts keeps a lower level and a turned-off tool of accounts that are not connected", async () => {
    const a3 = { kind: "account", account: "a3", integration: "site" } as const;
    const a4 = { kind: "account", account: "a4", integration: "site" } as const;
    const all = grantOf("default", "readWrite");
    const edited = { ...all, entries: [held(a2, "read"), held(a3, "readWrite", [send.name]), held(a4, "readWrite", [send.name])] };
    expect(await savedFrom([a1], { ...all, entries: [held(a4, "readWrite")] }, edited)).toEqual(edited);
  });

  test("K3: a Save for all accounts that leaves out an account that is not connected and a connection keeps the entry of the account alone", async () => {
    const all = grantOf("default", "readWrite");
    const off: Grant = { ...all, newTools: "off", entries: [held(a2, "readWrite")] };
    const added = await savedFrom([a1], off, { ...off, known: [send.name], entries: [] }, { accepted: [{ resource: a1, names: [send.name] }], removed: [] });
    const lowered = await savedFrom([a1], { ...all, entries: [held(a2, "read"), held(c1, "read")] }, grantOf("default", "read"));
    expect({ added: added.entries, lowered: lowered.entries }).toEqual({ added: [held(a2, "readWrite", [send.name])], lowered: [held(a2, "read"), held(a1, "readWrite")] });
  });

  test("K3: a tool that a Save adds stays off on an account that is not connected", async () => {
    const both = [held(a1, "readWrite"), held(a2, "readWrite")];
    const off: Grant = { ...named(both), newTools: "off" };
    const edit = { accepted: [a1, a2].map((resource) => ({ resource, names: [send.name] })), removed: [] };
    const saved = await savedFrom([a1], off, { ...off, known: [send.name] }, edit);
    expect(saved.entries).toEqual([held(a1, "readWrite"), held(a2, "readWrite", [send.name])]);
  });

  test("K2: two successive Saves, each with the revision the one before returned, both succeed", async () => {
    const outcomes = await served(store(), owner, seamsWith([a1]), (client) =>
      Effect.gen(function* () {
        const first = yield* client["client access"]({ principal: stdio("default") });
        const second = yield* client["client grant"]({ grant: grantOf("default", "read"), expectedRevision: first.revision, edit: noEdit });
        const third = yield* Effect.result(client["client grant"]({ grant: grantOf("default", "readWrite"), expectedRevision: second.revision, edit: noEdit }));
        return Result.match(third, { onFailure: (error) => error._tag, onSuccess: ({ grant }) => grant.selection });
      }),
    );
    expect(outcomes).toEqual({ kind: "allAccounts", defaultLevel: "readWrite" });
  });
});

describe("attempt show", () => {
  test("is an MCP tool of every profile, desktop control off included, and answers over MCP only under the caller's write grant for that account, with no journal read before", async () => {
    const file = store();
    let lookups = 0;
    const seams = Layer.mergeAll(
      accountsOf([{ kind: "account", account: "a1", integration: "site" }, { kind: "account", account: "a2", integration: "site" }]),
      Layer.succeed(PlatformTools)({ current: Effect.succeed([send]) }),
      Layer.succeed(WriteJournal)({ list: () => Effect.succeed([]), resolve: () => Effect.succeed(Option.none()),
        find: (_, intentId) =>
          Effect.sync(() => {
            lookups += 1;
            return intentId === "k1" ? Option.some(found) : Option.none();
          }),
      }),
    );
    const onlyA2: Grant = { principal: { entry: "stdio", profile: "default" }, selection: { kind: "namedAccounts" }, newTools: "level", known: [], entries: [{ kind: "account", account: "a2", integration: "site", level: "readWrite", exceptions: [] }] };
    const observed = await Effect.runPromise(
      Effect.gen(function* () {
        const tools = yield* actionTools;
        const toolbox = yield* makeToolbox({ tools, resources: [] });
        const call = (account: string) =>
          Effect.map(Effect.result(Effect.map(toolbox.dispatcher.dispatch({ tool: "ownmcp_attempt_show", input: { tool: send.name, account, intentId: "k1" } }), ({ value }) => value).pipe(Effect.provideService(Principal, actingAs("default")))), outcome);
        const profiles = yield* Profiles;
        const withoutDesktopControl = tools.map((tool) => tool.definition.name).filter((name) => !toolbox.desktopControl(name));
        yield* regranted(grantOf("default", "read"));
        const readOnly = yield* call("a1");
        const lookupsReadOnly = lookups;
        yield* regranted(grantOf("default", "readWrite"));
        const granted = yield* call("a1");
        const lookupsGranted = lookups;
        yield* regranted(onlyA2);
        const otherAccount = yield* call("a1");
        return { withoutDesktopControl, readOnly, lookupsReadOnly, granted, lookupsGranted, otherAccount, lookupsOtherAccount: lookups - lookupsGranted };
      }).pipe(Effect.provide(layerProfiles(file).pipe(Layer.provideMerge(seams)))),
    );
    expect(observed).toEqual({
      withoutDesktopControl: ["ownmcp_attempt_show", "ownmcp_attempt_list"],
      readOnly: "GrantDenied",
      lookupsReadOnly: 0,
      granted: shown("default"),
      lookupsGranted: 1,
      otherAccount: "GrantDenied",
      lookupsOtherAccount: 0,
    });
  });

  test("answers an attempt id over MCP from the caller's own scope after one lookup, and denies it once the recorded account lost write while another kept it", async () => {
    const file = store();
    let lookups = 0;
    const seams = Layer.mergeAll(
      accountsOf([{ kind: "account", account: "a1", integration: "site" }, { kind: "account", account: "a2", integration: "site" }]),
      Layer.succeed(PlatformTools)({ current: Effect.succeed([send]) }),
      Layer.succeed(WriteJournal)({ list: () => Effect.succeed([]),
        find: () => Effect.succeed(Option.none()),
        resolve: (scope, attemptId) =>
          Effect.sync(() => {
            lookups += 1;
            return scope === "default" && attemptId === "h1" ? Option.some({ ...found, account: "a1" }) : Option.none();
          }),
      }),
    );
    const reduced: Grant = {
      principal: { entry: "stdio", profile: "default" },
      selection: { kind: "namedAccounts" },
      newTools: "level", known: [],
      entries: [
        { kind: "account", account: "a1", integration: "site", level: "read", exceptions: [] },
        { kind: "account", account: "a2", integration: "site", level: "readWrite", exceptions: [] },
      ],
    };
    const observed = await Effect.runPromise(
      Effect.gen(function* () {
        const toolbox = yield* makeToolbox({ tools: yield* actionTools, resources: [] });
        const show = Effect.map(Effect.result(Effect.map(toolbox.dispatcher.dispatch({ tool: "ownmcp_attempt_show", input: { attemptId: "h1" } }), ({ value }) => value).pipe(Effect.provideService(Principal, actingAs("default")))), outcome);
        const profiles = yield* Profiles;
        yield* regranted(grantOf("default", "readWrite"));
        const granted = yield* show;
        const lookupsGranted = lookups;
        yield* regranted(reduced);
        const denied = yield* show;
        return { granted, lookupsGranted, denied, lookupsDenied: lookups - lookupsGranted };
      }).pipe(Effect.provide(layerProfiles(file).pipe(Layer.provideMerge(seams)))),
    );
    expect(observed).toEqual({ granted: shown("default"), lookupsGranted: 1, denied: "GrantDenied", lookupsDenied: 1 });
  });

  test("reads a committed write and a verified absence under the caller's write grant, denies without a lookup after a reduction, and reads the owner's own scope", async () => {
    const file = store();
    let lookups = 0;
    const seams = Layer.mergeAll(
      accountsOf([{ kind: "account", account: "a1", integration: "site" }]),
      Layer.succeed(PlatformTools)({ current: Effect.succeed([send]) }),
      Layer.succeed(WriteJournal)({ list: () => Effect.succeed([]), resolve: () => Effect.succeed(Option.none()),
        find: (authority, intentId) =>
          Effect.sync(() => {
            lookups += 1;
            return scopeOf(authority.principal) === "default" && intentId === "k1" ? Option.some(found) : Option.none();
          }),
      }),
    );
    const read = (intentId: string) => ({ tool: send.name, account: "a1", intentId });
    const asCaller = await served(file, actingAs("default"), seams, (client) =>
      Effect.gen(function* () {
        const profiles = yield* Profiles;
        yield* regranted(grantOf("default", "readWrite"));
        const settled = outcome(yield* Effect.result(client["attempt show"](read("k1"))));
        const unused = outcome(yield* Effect.result(client["attempt show"](read("k9"))));
        const before = lookups;
        yield* regranted(grantOf("default", "read"));
        const reduced = outcome(yield* Effect.result(client["attempt show"](read("k1"))));
        yield* regranted(grantOf("default", "readWrite"));
        return { settled, unused, reduced, lookupsAfterReduction: lookups - before };
      }),
    );
    const withoutProfile = await served(file, owner, seams, (client) => Effect.map(Effect.result(client["attempt show"](read("k1"))), outcome));
    expect({ ...asCaller, withoutProfile }).toEqual({ settled: stated("default"), unused: { state: "absent" }, reduced: "GrantDenied", lookupsAfterReduction: 0, withoutProfile: { state: "absent" } });
  });

  test("reads one intent of profiles default, local and local-user on one account as three records, each with its own writer, on MCP and through the RPC client", async () => {
    const profiles = ["default", "local", "local-user"];
    const file = path.join(scratch("grant-actions"), "profiles.json");
    fs.writeFileSync(file, JSON.stringify({ profiles: profiles.map((id) => ({ id, desktopControl: true })) }));
    const seams = Layer.mergeAll(
      accountsOf([{ kind: "account", account: "a1", integration: "site" }]),
      Layer.succeed(PlatformTools)({ current: Effect.succeed([send]) }),
      Layer.succeed(WriteJournal)({ list: () => Effect.succeed([]),
        resolve: () => Effect.succeed(Option.none()),
        find: ({ principal }, intentId) => Effect.succeed(principal._tag === "profile" && intentId === "k1" ? Option.some({ tool: send.name, record: committedOf(`r-${principal.profile}`), settledAt }) : Option.none()),
      }),
    );
    const read = { tool: send.name, account: "a1", intentId: "k1" };
    await Effect.runPromise(Effect.forEach(profiles, (profile) => regranted(grantOf(profile, "readWrite"))).pipe(Effect.provide(layerProfiles(file).pipe(Layer.provide(layerNoAccounts)))));
    const rpc = [];
    for (const profile of profiles) rpc.push(await served(file, actingAs(profile), seams, (client) => Effect.map(Effect.result(client["attempt show"](read)), outcome)));
    const mcp = await Effect.runPromise(
      Effect.gen(function* () {
        const toolbox = yield* makeToolbox({ tools: yield* actionTools, resources: [] });
        return yield* Effect.forEach(profiles, (profile) => Effect.map(Effect.result(Effect.map(toolbox.dispatcher.dispatch({ tool: "ownmcp_attempt_show", input: read }), ({ value }) => value).pipe(Effect.provideService(Principal, actingAs(profile)))), outcome));
      }).pipe(Effect.provide(layerProfiles(file).pipe(Layer.provideMerge(seams)))),
    );
    expect({ rpc, mcp }).toEqual({ rpc: profiles.map((profile) => stated(profile, `r-${profile}`)), mcp: profiles.map((profile) => shown(profile, `r-${profile}`)) });
  });

  test("P5: refuses the record over MCP when the grant is revoked inside the journal lookup", async () => {
    const file = store();
    let lookups = 0;
    const seams = Layer.mergeAll(
      accountsOf([{ kind: "account", account: "a1", integration: "site" }]),
      Layer.succeed(PlatformTools)({ current: Effect.succeed([send]) }),
      Layer.succeed(WriteJournal)({ list: () => Effect.succeed([]),
        resolve: () => Effect.succeed(Option.none()),
        find: () =>
          Effect.gen(function* () {
            lookups += 1;
            yield* Effect.orDie(regranted(grantOf("default", "read")));
            return Option.some(found);
          }),
      }),
    );
    const observed = await Effect.runPromise(
      Effect.gen(function* () {
        const toolbox = yield* makeToolbox({ tools: yield* actionTools, resources: [] });
        yield* regranted(grantOf("default", "readWrite"));
        const answer = yield* Effect.map(Effect.result(Effect.map(toolbox.dispatcher.dispatch({ tool: "ownmcp_attempt_show", input: { tool: send.name, account: "a1", intentId: "k1" } }), ({ value }) => value).pipe(Effect.provideService(Principal, actingAs("default")))), outcome);
        return { answer, lookups };
      }).pipe(Effect.provide(layerProfiles(file).pipe(Layer.provideMerge(seams)))),
    );
    expect(observed).toEqual({ answer: "GrantDenied", lookups: 1 });
  });
});

describe("attempt list", () => {
  test("L7: passes 20 rows as the limit when the call names none, and the named limit otherwise", async () => {
    const limits: Array<number> = [];
    const seams = Layer.mergeAll(
      accountsOf([{ kind: "account", account: "a1", integration: "site" }]),
      Layer.succeed(PlatformTools)({ current: Effect.succeed([send]) }),
      Layer.succeed(WriteJournal)({ find: () => Effect.succeed(Option.none()), resolve: () => Effect.succeed(Option.none()), list: (_, limit) => Effect.sync(() => (limits.push(limit), [])) }),
    );
    const answers = await served(store(), owner, seams, (client) => Effect.all([client["attempt list"]({ tool: send.name, account: "a1" }), client["attempt list"]({ tool: send.name, account: "a1", limit: 7 })]));
    expect({ answers, limits }).toEqual({ answers: [{ attempts: [] }, { attempts: [] }], limits: [20, 7] });
  });
});
