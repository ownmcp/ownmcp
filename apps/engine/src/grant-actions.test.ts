import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import type { AttemptRecord, AttemptState } from "@ownmcp.dev/contracts/attempt";
import type { CatalogError } from "@ownmcp.dev/contracts/errors";
import type { Entry, Grant, GrantEdit, Level } from "@ownmcp.dev/contracts/grant";
import { firstConnection } from "@ownmcp.dev/core/account";
import { type CurrentTool, listed, type Resource, resourceLevel, scopeOf } from "@ownmcp.dev/core/grant";
import { DateTime, Effect, Layer, Option, Result, Stream } from "effect";
import { type Client, connected } from "../test/actions-client.ts";
import { scratch } from "../test/harness.ts";
import { actionTools, layerActionsFor } from "./actions.ts";
import { accountsOf, layerNoAccounts, layerNoPlatform } from "../test/admission-seams.ts";
import { noEdit, regranted } from "../test/grants.ts";
import { fixtureRecipe } from "../test/platform-engine.ts";
import { AccountData } from "./account-data.ts";
import { Installed, type Known, toolsOf } from "./accounts.ts";
import { recipeProvider } from "./offered.ts";
import { Accounts, type AdmissionServices, PlatformTools, WriteHistory, WriteJournal, WrittenTools } from "./admission.ts";
import { type ActionCaller, actingAs, layerProfiles, owner, Principal, Profiles, stdio } from "./profiles.ts";
import { makeToolbox } from "./tools.ts";

const send: CurrentTool = { name: "site_message_send", effect: "write", integration: "site" };

const committedOf = (receipt: string) => ({ state: "committed" as const, receipt, value: { id: "m-1" }, continuation: { read: "site_messages_list", id: "m-1" } });

const committed: AttemptRecord = committedOf("r-1");

const settledAt = Date.parse("2026-12-10T09:00:00.000Z");

const found = { id: "h1", tool: send.name, record: committed, settledAt };

const stated = (profile: string, receipt = "r-1"): AttemptState => ({ ...committedOf(receipt), principal: { entry: "stdio", profile }, settledAt: DateTime.makeUnsafe(settledAt) });

const shown = (profile: string, receipt = "r-1") => ({ ...committedOf(receipt), principal: { entry: "stdio", profile }, settledAt: "2026-12-10T09:00:00.000Z" });

const grantOf = (profile: string, defaultLevel: "read" | "readWrite"): Grant => ({ principal: { entry: "stdio", profile }, selection: { kind: "allAccounts", defaultLevel }, newTools: "level", known: [], entries: [] });

const store = () => {
  const file = path.join(scratch("grant-actions"), "profiles.json");
  fs.writeFileSync(file, JSON.stringify({ profiles: [{ id: "default", desktopControl: true }, { id: "work", desktopControl: true }] }));
  return file;
};

const outcome = <A, E extends { readonly _tag: string }>(result: Result.Result<A, E>) => Result.match(result, { onFailure: (error): A | string => error._tag, onSuccess: (value): A | string => value });

const served = <A, E>(file: string, principal: ActionCaller, seams: Layer.Layer<AdmissionServices>, program: (client: Client) => Effect.Effect<A, E>) =>
  Effect.runPromise(Effect.scoped(Effect.flatMap(connected, program)).pipe(Effect.provide(Layer.mergeAll(layerActionsFor(principal).pipe(Layer.provide(seams)), layerProfiles(file).pipe(Layer.provide(seams))))));

const knownAs = (present: ReadonlyArray<Resource & { readonly kind: "account" }>, gone: ReadonlyArray<Resource & { readonly kind: "account" }>) => {
  const known = Effect.succeed([...present, ...gone].map(({ account, integration }, at): Known => ({ account, integration, number: at + 1, placement: "device", state: at < present.length ? "active" : "disconnected" })));
  return Layer.succeed(Installed)({ known, ever: known, integrationOf: (named) => Option.some(recipeProvider(named, fixtureRecipe, "")), formerly: (named) => Option.some({ name: fixtureRecipe.document.name, tools: toolsOf(named, fixtureRecipe) }), usable: () => [], withoutAccounts: () => [] });
};

test("the saved files of an account and the deletion with them are denied to an assistant with read and write on the account, also when its call reaches the handler", async () => {
  const held = { kind: "account", account: "a1", integration: "site" } as const;
  const answers = await served(store(), actingAs("default"), Layer.mergeAll(layerNoPlatform, knownAs([], [held])), (client) =>
    Effect.andThen(
      regranted(grantOf("default", "readWrite")),
      Effect.forEach([client["account files"]({ account: held.account }), client["account open-folder"]({ account: held.account }), client["account delete"]({ account: held.account, files: "keep" })], (call) => Effect.map(Effect.result<unknown, CatalogError, never>(call), outcome)),
    ),
  );
  expect(answers).toEqual(["GrantDenied", "GrantDenied", "GrantDenied"]);
});

test("account label changes the account for the owner and for an assistant with desktop control, and is denied without desktop control and for an account outside the rights, also when the call reaches the handler", async () => {
  const [held, hidden] = [{ kind: "account", account: "a1", integration: "site" }, { kind: "account", account: "a2", integration: "site" }] as const;
  const renamed: Array<string> = [];
  const naming = Layer.succeed(AccountData)({
    ...AccountData.defaultValue(),
    relabel: (account, label) => Effect.sync(() => (renamed.push(`${account} ${label}`), { _tag: "Unchanged" as const, account: firstConnection })),
  });
  const named = (caller: ActionCaller, account: string, desktopControl = true) =>
    served(store(), caller, Layer.mergeAll(layerNoPlatform, knownAs([held, hidden], []), naming), (client) =>
      Effect.gen(function* () {
        yield* regranted({ principal: { entry: "stdio", profile: "default" }, selection: { kind: "namedAccounts" }, newTools: "level", known: [], entries: [{ ...held, level: "readWrite", exceptions: [] }] });
        yield* Effect.flatMap(Profiles, ({ turn }) => turn("default", "desktopControl", desktopControl));
        return yield* Effect.map(Effect.result(client["account label"]({ account, label: "Ann" })), outcome);
      }),
    );
  const answers = [await named(owner, "a2"), await named(actingAs("default"), "a1"), await named(actingAs("default"), "a1", false), await named(actingAs("default"), "a2")];
  expect({ answers, renamed }).toEqual({ answers: [{ account: "a2", state: "active", label: "Ann" }, { account: "a1", state: "active", label: "Ann" }, "GrantDenied", "GrantDenied"], renamed: ["a2 Ann", "a1 Ann"] });
});

test("the deletion of saved data and of recordings, and the list of who has some, are denied to an assistant with read and write on the account, also when its call reaches the handler", async () => {
  const held = { kind: "account", account: "a1", integration: "site" } as const;
  const asked: Array<string> = [];
  const erasing = Layer.succeed(AccountData)({
    erase: (account) => Effect.sync(() => (asked.push(account), { _tag: "Done" as const, state: "erased" as const, classes: [] })),
    filesOf: () => Effect.die(new Error("No file is asked for.")),
    relabel: () => Effect.succeed({ _tag: "Absent" as const }),
    relabelled: Stream.empty,
    captureOwners: Effect.succeed([]),
    eraseCaptures: (owned) => Effect.sync(() => void asked.push(owned._tag === "Site" ? owned.site : owned.account)),
  });
  const deletedBy = (caller: ActionCaller) =>
    served(store(), caller, Layer.mergeAll(layerNoPlatform, knownAs([], [held]), erasing), (client) =>
      Effect.andThen(regranted(grantOf("default", "readWrite")), Effect.map(Effect.result(client["account delete-data"]({ account: held.account, classes: ["mirror"] })), outcome)),
    );
  const recordingsBy = (caller: ActionCaller, input: { readonly account?: string; readonly site?: string }) =>
    served(store(), caller, Layer.mergeAll(layerNoPlatform, knownAs([], [held]), erasing), (client) => Effect.andThen(regranted(grantOf("default", "readWrite")), Effect.map(Effect.result(client["capture delete"](input)), outcome)));
  const inputs = [{}, { account: held.account }, { site: "shop.example" }];
  const assistant: Array<unknown> = [await deletedBy(actingAs("default"))];
  for (const input of inputs) assistant.push(await recordingsBy(actingAs("default"), input));
  const before = [...asked];
  const byOwner = [];
  for (const input of inputs) byOwner.push(await recordingsBy(owner, input));
  expect({ assistant, before, owner: await deletedBy(owner), byOwner, asked }).toEqual({
    assistant: inputs.map(() => "GrantDenied").concat("GrantDenied"),
    before: [],
    owner: { account: "a1", state: "erased", classes: [] },
    byOwner: [{ deletion: null, owners: [] }, { deletion: { result: "erased" }, owners: [] }, { deletion: { result: "erased" }, owners: [] }],
    asked: ["a1", "shop.example", "a1"],
  });
});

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
  const seamsWith = (resources: ReadonlyArray<Resource>, tools: ReadonlyArray<CurrentTool> = [send]) =>
    Layer.mergeAll(
      accountsOf(resources),
      Layer.succeed(PlatformTools)({ current: Effect.succeed(tools) }),
      Layer.succeed(WriteJournal)({ renewedAt: Effect.succeed(undefined), emptiedAt: () => Effect.succeed(undefined), find: () => Effect.succeed(Option.none()), resolve: () => Effect.succeed(Option.none()), list: () => Effect.succeed([]) }),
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

  const brandNew = { kind: "account", account: "a9", integration: "site" } as const;

  const savedBeside = (gone: ReadonlyArray<typeof a1 | typeof a2>, saved: Grant, ...saves: ReadonlyArray<{ readonly grant: Grant; readonly edit?: GrantEdit }>) =>
    served(store(), owner, Layer.merge(seamsWith([a1]), knownAs([a1], gone)), (client) =>
      Effect.gen(function* () {
        yield* regranted(saved);
        for (const { grant, edit = noEdit } of saves) {
          const { revision } = yield* client["client access"]({ principal: stdio("default") });
          yield* client["client grant"]({ grant, expectedRevision: revision, edit });
        }
        return (yield* client["client access"]({ principal: stdio("default") })).grant;
      }),
    );

  const levelsIn = (grant: Grant) => ({ left: resourceLevel(grant, a2), brandNew: resourceLevel(grant, brandNew) });

  test("K3: a disconnected account without an entry keeps its level when a Save raises the one for new accounts, and a brand-new account gets the new one", async () => {
    const raised = { ...grantOf("default", "readWrite"), entries: [held(a1, "read")] };
    expect(levelsIn(await savedBeside([a2], grantOf("default", "read"), { grant: raised }))).toEqual({ left: "read", brandNew: "readWrite" });
  });

  test("K3: a disconnected account does not come back with more access after one Save to No access and one to Read and write", async () => {
    const none: Grant = { ...grantOf("default", "read"), selection: { kind: "allAccounts", defaultLevel: "none" }, entries: [held(a1, "read")] };
    const raised = { ...grantOf("default", "readWrite"), entries: [held(a1, "read")] };
    expect(levelsIn(await savedBeside([a2], grantOf("default", "read"), { grant: none }, { grant: raised }))).toEqual({ left: "none", brandNew: "readWrite" });
  });

  test("K3: an action that a Save turns on stays off on a disconnected account without an entry, also when the Save names that account, and is on for a brand-new one", async () => {
    const off: Grant = { ...grantOf("default", "readWrite"), newTools: "off" };
    const saved = await Promise.all(
      [[a1], [a1, a2]].map((accepted) => savedBeside([a2], off, { grant: { ...off, known: [send.name] }, edit: { accepted: accepted.map((resource) => ({ resource, names: [send.name] })), removed: [] } })),
    );
    expect(saved.map((grant) => [a1, a2, brandNew].map((account) => listed(grant, [account], [send]).length))).toEqual([
      [1, 0, 1],
      [1, 0, 1],
    ]);
  });

  test("K3: an action that a Save turns on for another account is off on an account that left after the page was opened, also after its return, and on for one that was never there", async () => {
    let left = false;
    const present = Effect.sync(() => (left ? [a1] : [a1, a2]));
    const known = Effect.sync(() => [a1, a2].map(({ account, integration }, at): Known => ({ account, integration, number: at + 1, placement: "device", state: left && account === a2.account ? "disconnected" : "active" })));
    const seams = Layer.mergeAll(
      seamsWith([]),
      Layer.succeed(Accounts)({ current: present, changes: Stream.never }),
      Layer.succeed(Installed)({ known, ever: known, integrationOf: (named) => Option.some(recipeProvider(named, fixtureRecipe, "")), formerly: (named) => Option.some({ name: fixtureRecipe.document.name, tools: toolsOf(named, fixtureRecipe) }), usable: () => [], withoutAccounts: () => [] }),
    );
    const off: Grant = { ...grantOf("default", "readWrite"), newTools: "off" };
    const onIn = (grant: Grant, account: Resource) => Effect.map(present, (accounts) => listed(grant, [...accounts, brandNew].filter((held) => held === account), [send]).length);
    const seen = await served(store(), owner, seams, (client) =>
      Effect.gen(function* () {
        yield* regranted(off);
        const page = yield* client["client access"]({ principal: stdio("default") });
        const shown = { ...page.grant, known: [send.name], entries: [held(a1, "readWrite"), held(a2, "readWrite")] };
        left = true;
        yield* client["client grant"]({ grant: shown, expectedRevision: page.revision, edit: { accepted: [{ resource: a1, names: [send.name] }], removed: [] } });
        left = false;
        const { grant } = yield* client["client access"]({ principal: stdio("default") });
        return { chosen: yield* onIn(grant, a1), returned: yield* onIn(grant, a2), brandNew: yield* onIn(grant, brandNew) };
      }),
    );
    expect(seen).toEqual({ chosen: 1, returned: 0, brandNew: 1 });
  });

  test("K3: an action that was off stays off on disconnected accounts with and without an entry when new actions start on, and is on for a brand-new one", async () => {
    const a3 = { kind: "account", account: "a3", integration: "site" } as const;
    const off: Grant = { ...grantOf("default", "readWrite"), newTools: "off", known: ["whoami"], entries: [held(a2, "readWrite")] };
    const saved = await served(store(), owner, Layer.merge(seamsWith([a1]), knownAs([a1], [a2, a3])), (client) =>
      Effect.gen(function* () {
        yield* regranted(off);
        const { revision } = yield* client["client access"]({ principal: stdio("default") });
        return (yield* client["client grant"]({ grant: { ...off, newTools: "level", entries: [] }, expectedRevision: revision, edit: noEdit })).grant;
      }),
    );
    const tools: ReadonlyArray<CurrentTool> = [{ name: "send_message", effect: "write", integration: "site" }, { name: "whoami", effect: "read", integration: "site" }];
    expect([a1, a2, a3, brandNew].map((account) => listed(saved, [account], tools).map(({ name }) => name))).toEqual([["send_message", "whoami"], ["whoami"], ["whoami"], ["send_message", "whoami"]]);
  });

  test("a read that a new version turns into a change is off as a new tool while new tools are off, and on once the person accepts it", async () => {
    const tidy: CurrentTool = { name: "site_messages_tidy", effect: "read", integration: "site" };
    const became: CurrentTool = { ...tidy, effect: "write" };
    const accessed = <A, E>(file: string, tools: ReadonlyArray<CurrentTool>, use: (client: Client) => Effect.Effect<A, E>) => served(file, owner, seamsWith([a1], tools), use);
    const access = (client: Client) => client["client access"]({ principal: stdio("default") });
    const on = (grant: Grant, tools: ReadonlyArray<CurrentTool>) => listed(grant, [a1], tools).map(({ name }) => name);
    const turnedOff = (file: string) =>
      accessed(file, [tidy, send], (client) => Effect.andThen(regranted(grantOf("default", "readWrite")), Effect.flatMap(access(client), ({ grant, revision }) => client["client grant"]({ grant: { ...grant, newTools: "off" }, expectedRevision: revision, edit: noEdit }))));
    const [file, other] = [store(), store()];
    const before = await turnedOff(file);
    const seen = await accessed(file, [became, send], (client) =>
      Effect.gen(function* () {
        const after = yield* access(client);
        const untouched = yield* client["client grant"]({ grant: { ...after.grant, entries: [held(a1, "readWrite")] }, expectedRevision: after.revision, edit: noEdit });
        const accepted = yield* client["client grant"]({ grant: { ...untouched.grant, known: [...untouched.grant.known, tidy.name] }, expectedRevision: untouched.revision, edit: { accepted: [{ resource: a1, names: [tidy.name] }], removed: [] } });
        return { known: after.grant.known, after: on(after.grant, [became, send]), untouched: on(untouched.grant, [became, send]), accepted: on(accepted.grant, [became, send]), again: on((yield* access(client)).grant, [became, send]) };
      }),
    );
    const { grant, revision } = await turnedOff(other);
    const stale = await accessed(other, [became, send], (client) => client["client grant"]({ grant, expectedRevision: revision, edit: noEdit }));
    expect({ before: on(before.grant, [tidy, send]), ...seen, stale: on(stale.grant, [became, send]) }).toEqual({
      before: [tidy.name, send.name],
      known: [send.name],
      after: [send.name],
      untouched: [send.name],
      accepted: [tidy.name, send.name],
      again: [tidy.name, send.name],
      stale: [send.name],
    });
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
      Layer.succeed(WriteJournal)({ renewedAt: Effect.succeed(undefined), emptiedAt: () => Effect.succeed(undefined), list: () => Effect.succeed([]), resolve: () => Effect.succeed(Option.none()),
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
        const toolbox = yield* makeToolbox({ tools });
        const call = (account: string) =>
          Effect.map(Effect.result(Effect.map(toolbox.dispatcher.dispatch({ tool: "ownmcp_attempt_show", input: { tool: send.name, account, intentId: "k1" } }), ({ value }) => value).pipe(Effect.provideService(Principal, actingAs("default")))), outcome);
        const profiles = yield* Profiles;
        const withoutDesktopControl = tools.map((tool) => tool.definition.name).filter((name) => toolbox.switchOf(name) === undefined);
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
      withoutDesktopControl: ["ownmcp_attempt_show", "ownmcp_attempt_list", "ownmcp_attempt_check", "ownmcp_event_read", "ownmcp_feed_snapshot"],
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
      Layer.succeed(WriteJournal)({ renewedAt: Effect.succeed(undefined), emptiedAt: () => Effect.succeed(undefined), list: () => Effect.succeed([]),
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
        const toolbox = yield* makeToolbox({ tools: yield* actionTools });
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
      Layer.succeed(WriteJournal)({ renewedAt: Effect.succeed(undefined), emptiedAt: () => Effect.succeed(undefined), list: () => Effect.succeed([]), resolve: () => Effect.succeed(Option.none()),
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
      Layer.succeed(WriteJournal)({ renewedAt: Effect.succeed(undefined), emptiedAt: () => Effect.succeed(undefined), list: () => Effect.succeed([]),
        resolve: () => Effect.succeed(Option.none()),
        find: ({ principal }, intentId) => Effect.succeed(principal._tag === "profile" && intentId === "k1" ? Option.some({ id: "h1", tool: send.name, record: committedOf(`r-${principal.profile}`), settledAt }) : Option.none()),
      }),
    );
    const read = { tool: send.name, account: "a1", intentId: "k1" };
    await Effect.runPromise(Effect.forEach(profiles, (profile) => regranted(grantOf(profile, "readWrite"))).pipe(Effect.provide(layerProfiles(file).pipe(Layer.provide(layerNoAccounts)))));
    const rpc = [];
    for (const profile of profiles) rpc.push(await served(file, actingAs(profile), seams, (client) => Effect.map(Effect.result(client["attempt show"](read)), outcome)));
    const mcp = await Effect.runPromise(
      Effect.gen(function* () {
        const toolbox = yield* makeToolbox({ tools: yield* actionTools });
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
      Layer.succeed(WriteJournal)({ renewedAt: Effect.succeed(undefined), emptiedAt: () => Effect.succeed(undefined), list: () => Effect.succeed([]),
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
        const toolbox = yield* makeToolbox({ tools: yield* actionTools });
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
      Layer.succeed(WriteJournal)({ renewedAt: Effect.succeed(undefined), emptiedAt: () => Effect.succeed(undefined), find: () => Effect.succeed(Option.none()), resolve: () => Effect.succeed(Option.none()), list: (_, limit) => Effect.sync(() => (limits.push(limit), [])) }),
    );
    const answers = await served(store(), owner, seams, (client) => Effect.all([client["attempt list"]({ tool: send.name, account: "a1" }), client["attempt list"]({ tool: send.name, account: "a1", limit: 7 })]));
    expect({ answers, limits }).toEqual({ answers: [{ attempts: [] }, { attempts: [] }], limits: [20, 7] });
  });
});

test("activity writes asks for 20 rows when the call names no limit, and for the named number otherwise", async () => {
  const limits: Array<number> = [];
  const history = Layer.succeed(WriteHistory)({ page: ({ limit }) => Effect.sync(() => (limits.push(limit), { writes: [], cursor: null })) });
  await served(store(), owner, Layer.merge(layerNoPlatform, history), (client) => Effect.all([client["activity writes"]({}), client["activity writes"]({ limit: 7 })]));
  expect(limits).toEqual([20, 7]);
});

describe("the attempts of an account that left as the last one of its site", () => {
  const left = { kind: "account", account: "a1", integration: "site" } as const;
  const write = { tool: "send_message", account: left.account };
  const seams = Layer.mergeAll(
    layerNoPlatform,
    Layer.succeed(WriteJournal)({
      renewedAt: Effect.succeed(undefined),
      emptiedAt: () => Effect.succeed(undefined),
      find: () => Effect.succeed(Option.some({ ...found, tool: write.tool })),
      resolve: () => Effect.succeed(Option.some({ ...found, tool: write.tool, account: left.account })),
      list: () => Effect.succeed([{ attemptId: "h1", state: "committed" as const }]),
    }),
    knownAs([], [left]),
  );
  const seen = (caller: ActionCaller, level: Level) =>
    served(store(), caller, seams, (client) =>
      Effect.gen(function* () {
        yield* regranted({ ...grantOf("work", "read"), entries: [{ ...left, level, exceptions: [] }] });
        const show = (request: Parameters<typeof client["attempt show"]>[0]) => Effect.map(Effect.result(client["attempt show"](request)), (result) => (Result.isSuccess(result) ? result.success.state : result.failure._tag));
        const list = Effect.map(Effect.result(client["attempt list"](write)), (result) => (Result.isSuccess(result) ? result.success.attempts.length : result.failure._tag));
        return [yield* show({ ...write, intentId: "i-1" }), yield* show({ attemptId: "h1" }), yield* list];
      }),
    );

  test("stay readable for the owner and for a client with read and write on it, and closed for the others", async () => {
    expect({ owner: await seen(owner, "none"), writer: await seen(actingAs("work"), "readWrite"), reader: await seen(actingAs("work"), "read"), other: await seen(actingAs("default"), "readWrite") }).toEqual({
      owner: ["committed", "committed", 1],
      writer: ["committed", "committed", 1],
      reader: ["GrantDenied", "GrantDenied", "GrantDenied"],
      other: ["GrantDenied", "GrantDenied", "GrantDenied"],
    });
  });
});

describe("the attempts of a write that the integration of its account does not offer now", () => {
  const gone = { kind: "account", account: "gone", integration: "gone-site" } as const;
  const kept = { kind: "account", account: "kept", integration: "kept-site" } as const;
  const tool = "send_message";
  const unclear: AttemptRecord = { state: "maybe_committed", retry: "check_first" };
  const offeredBy = ({ integration }: Resource, effect: CurrentTool["effect"] = "write"): CurrentTool => ({ name: tool, effect, integration });
  const wroteOn =
    (...accounts: ReadonlyArray<string>): WrittenTools =>
    (scope, asked) =>
      Effect.succeed(scope === "default" ? [] : asked.flatMap((account) => (accounts.includes(account) ? [{ account, tool }] : [])));
  const seamsOf = (accounts: ReadonlyArray<Resource>, tools: ReadonlyArray<CurrentTool>, written: WrittenTools) =>
    Layer.mergeAll(
      accountsOf(accounts),
      Layer.succeed(PlatformTools)({ current: Effect.succeed(tools) }),
      Layer.succeed(WriteJournal)({
        renewedAt: Effect.succeed(undefined),
        emptiedAt: () => Effect.succeed(undefined),
        find: () => Effect.succeed(Option.some({ id: "h1", tool, record: unclear, settledAt })),
        resolve: (_, account) => Effect.succeed(Option.some({ id: "h1", tool, record: unclear, settledAt, account })),
        list: () => Effect.succeed([{ attemptId: "h1", state: "maybe_committed" as const }]),
      }),
      Layer.succeed(WrittenTools)(written),
    );
  const entry = (resource: Resource, level: Level = "readWrite", exceptions: ReadonlyArray<string> = []): Entry => ({ ...resource, level, exceptions });
  const read = (caller: ActionCaller, seams: ReturnType<typeof seamsOf>, accounts: ReadonlyArray<string>, grant: Partial<Grant> = {}) =>
    served(store(), caller, seams, (client) =>
      Effect.gen(function* () {
        if (caller._tag === "Profile") yield* regranted({ principal: stdio(caller.profile), selection: { kind: "namedAccounts" }, newTools: "level", known: [], entries: [entry(gone), entry(kept)], ...grant });
        const answers: { [account: string]: ReadonlyArray<string> } = {};
        for (const account of accounts) {
          const shown = yield* Effect.forEach([{ tool, account, intentId: "i-1" }, { attemptId: account }], (request) => Effect.result(client["attempt show"](request)));
          const listed = yield* Effect.result(client["attempt list"]({ tool, account }));
          answers[account] = [...shown.map((result) => (Result.isSuccess(result) ? result.success.state : result.failure._tag)), Result.isSuccess(listed) ? listed.success.attempts.map(({ state }) => state).join() : listed.failure._tag];
        }
        return answers;
      }),
    );
  const every = (answer: string) => [answer, answer, answer];
  const callers = [owner, actingAs("work")];

  test("stay readable with their unclear outcome when another site offers the same name, in both orders, for the owner and for the client that wrote", async () => {
    const answers = [];
    for (const caller of callers)
      for (const accounts of [[gone, kept], [kept, gone]])
        for (const written of [wroteOn("gone", "kept"), wroteOn("kept", "gone")]) answers.push(await read(caller, seamsOf(accounts, [offeredBy(kept)], written), ["gone", "kept"]));
    expect(answers).toEqual(Array.from({ length: 8 }, () => ({ gone: every("maybe_committed"), kept: every("maybe_committed") })));
  });

  test("give no right to a site that offers the same name as a read and that the client never wrote on, and stay readable where their own site made the name a read", async () => {
    const answers = [];
    for (const caller of callers) answers.push([await read(caller, seamsOf([gone, kept], [offeredBy(kept, "read")], wroteOn("gone")), ["gone", "kept"]), await read(caller, seamsOf([kept], [offeredBy(kept, "read")], wroteOn("kept")), ["kept"])]);
    expect(answers).toEqual(callers.map(() => [{ gone: every("maybe_committed"), kept: every("GrantDenied") }, { kept: every("maybe_committed") }]));
  });

  test("answer GrantDenied to a client that only reads there, that never wrote there, whose grant takes the tool out, or that keeps new tools off and never knew the name", async () => {
    const seams = seamsOf([gone], [], wroteOn("gone"));
    const work = (grant: Partial<Grant>) => read(actingAs("work"), seams, ["gone"], grant);
    expect({
      reads: await work({ entries: [entry(gone, "read")] }),
      hidden: await work({ entries: [] }),
      excepted: await work({ entries: [entry(gone, "readWrite", [tool])] }),
      unknown: await work({ newTools: "off" }),
      known: await work({ newTools: "off", known: [tool] }),
      other: await read(actingAs("default"), seams, ["gone"]),
    }).toEqual({
      reads: { gone: every("GrantDenied") },
      hidden: { gone: every("GrantDenied") },
      excepted: { gone: every("GrantDenied") },
      unknown: { gone: every("GrantDenied") },
      known: { gone: every("maybe_committed") },
      other: { gone: every("GrantDenied") },
    });
  });

  test("are looked up by their old names only where the tools of today give no right", async () => {
    const seams = seamsOf([kept], [offeredBy(kept)], () => Effect.fail({ _tag: "StoreLocked" }));
    expect([await read(owner, seams, ["kept"]), await read(actingAs("work"), seams, ["kept"])]).toEqual(callers.map(() => ({ kept: every("maybe_committed") })));
  });

  test("answer the error of the store when it cannot be read, but GrantDenied to a client without write access", async () => {
    const seams = seamsOf([gone], [], () => Effect.fail({ _tag: "StoreLocked" }));
    expect({ owner: await read(owner, seams, ["gone"]), writer: await read(actingAs("work"), seams, ["gone"]), reader: await read(actingAs("work"), seams, ["gone"], { entries: [entry(gone, "read")] }) }).toEqual({
      owner: { gone: every("StoreLocked") },
      writer: { gone: every("StoreLocked") },
      reader: { gone: every("GrantDenied") },
    });
  });
});
