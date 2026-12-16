import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { actions, wholeWrite } from "@ownmcp/actions/registry";
import type { AttemptState } from "@ownmcp/contracts/attempt";
import type { Grant } from "@ownmcp/contracts/grant";
import type { CurrentTool } from "@ownmcp/core/grant";
import { Effect, Layer, Option, Result } from "effect";
import { RpcClient, RpcServer } from "effect/rpc";
import { scratch } from "../test/harness.ts";
import { actionTools, layerActionsFor } from "./actions.ts";
import { layerNoPlatform } from "../test/admission-seams.ts";
import { Accounts, type AdmissionServices, PlatformTools, WriteJournal } from "./admission.ts";
import { actingAs, type Caller, layerProfiles, owner, Principal, Profiles, stdio } from "./profiles.ts";
import { makeToolbox } from "./tools.ts";

const send: CurrentTool = { name: "site_message_send", effect: "write", integration: "site" };

const committed: AttemptState = { state: "committed", receipt: "r-1", value: { id: "m-1" }, continuation: { read: "site_messages_list", id: "m-1" } };

const grantOf = (profile: string, defaultLevel: "read" | "readWrite"): Grant => ({ principal: { entry: "stdio", profile }, selection: { kind: "allAccounts", defaultLevel }, tools: { kind: "all" }, entries: [] });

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

const served = <A, E>(file: string, principal: Caller, seams: Layer.Layer<AdmissionServices>, program: (client: Effect.Success<typeof connected>) => Effect.Effect<A, E>) =>
  Effect.runPromise(Effect.scoped(Effect.flatMap(connected, program)).pipe(Effect.provide(Layer.mergeAll(layerActionsFor(principal).pipe(Layer.provide(seams)), layerProfiles(file)))));

describe("client grant", () => {
  test("writes a grant that a restart keeps, refuses an unknown profile at its field, and is no MCP tool", async () => {
    const file = store();
    const answers = await served(file, owner, layerNoPlatform, (client) =>
      Effect.all({
        written: Effect.map(Effect.result(client["client grant"](grantOf("work", "readWrite"))), outcome),
        unknown: Effect.map(Effect.result(client["client grant"](grantOf("ghost", "readWrite"))), (result) => Result.match(result, { onFailure: (error) => (error._tag === "InputInvalid" ? error.paths : error._tag), onSuccess: () => "saved" })),
      }),
    );
    const reloaded = await Effect.runPromise(Effect.flatMap(Profiles, (profiles) => profiles.grant(stdio("work"))).pipe(Effect.provide(layerProfiles(file))));
    const tools = await Effect.runPromise(Effect.provide(actionTools, layerNoPlatform));
    const listed = tools.map((tool) => tool.definition.name).filter((name) => name === "ownmcp_client_grant");
    expect({ ...answers, reloaded, listed }).toEqual({ written: grantOf("work", "readWrite"), unknown: ["/principal/profile"], reloaded: grantOf("work", "readWrite"), listed: [] });
  });
});

describe("attempt show", () => {
  test("is an MCP tool of every profile, desktop control off included, and answers over MCP only under the caller's write grant for that account, with no journal read before", async () => {
    const file = store();
    let lookups = 0;
    const seams = Layer.mergeAll(
      Layer.succeed(Accounts)({ current: Effect.succeed([{ kind: "account", account: "a1", integration: "site" }, { kind: "account", account: "a2", integration: "site" }]) }),
      Layer.succeed(PlatformTools)({ current: Effect.succeed([send]) }),
      Layer.succeed(WriteJournal)({ resolve: () => Effect.succeed(Option.none()),
        find: (_, intentId) =>
          Effect.sync(() => {
            lookups += 1;
            return intentId === "k1" ? Option.some(committed) : Option.none();
          }),
      }),
    );
    const onlyA2: Grant = { principal: { entry: "stdio", profile: "default" }, selection: { kind: "namedAccounts" }, tools: { kind: "all" }, entries: [{ kind: "account", account: "a2", integration: "site", level: "readWrite", exceptions: [] }] };
    const observed = await Effect.runPromise(
      Effect.gen(function* () {
        const tools = yield* actionTools;
        const toolbox = yield* makeToolbox({ tools, resources: [] });
        const call = (account: string) =>
          Effect.map(Effect.result(toolbox.dispatcher.dispatch({ tool: "ownmcp_attempt_show", input: { tool: send.name, account, intentId: "k1" } }).pipe(Effect.provideService(Principal, actingAs("default")))), outcome);
        const profiles = yield* Profiles;
        const withoutDesktopControl = tools.map((tool) => tool.definition.name).filter((name) => !toolbox.desktopControl(name));
        yield* profiles.setGrant(grantOf("default", "read"));
        const readOnly = yield* call("a1");
        const lookupsReadOnly = lookups;
        yield* profiles.setGrant(grantOf("default", "readWrite"));
        const granted = yield* call("a1");
        const lookupsGranted = lookups;
        yield* profiles.setGrant(onlyA2);
        const otherAccount = yield* call("a1");
        return { withoutDesktopControl, readOnly, lookupsReadOnly, granted, lookupsGranted, otherAccount, lookupsOtherAccount: lookups - lookupsGranted };
      }).pipe(Effect.provide(Layer.mergeAll(seams, layerProfiles(file)))),
    );
    expect(observed).toEqual({
      withoutDesktopControl: ["ownmcp_attempt_show"],
      readOnly: "GrantDenied",
      lookupsReadOnly: 0,
      granted: committed,
      lookupsGranted: 1,
      otherAccount: "GrantDenied",
      lookupsOtherAccount: 0,
    });
  });

  test("answers an attempt id over MCP from the caller's own scope after one lookup, and denies it once the recorded account lost write while another kept it", async () => {
    const file = store();
    let lookups = 0;
    const seams = Layer.mergeAll(
      Layer.succeed(Accounts)({ current: Effect.succeed([{ kind: "account", account: "a1", integration: "site" }, { kind: "account", account: "a2", integration: "site" }]) }),
      Layer.succeed(PlatformTools)({ current: Effect.succeed([send]) }),
      Layer.succeed(WriteJournal)({
        find: () => Effect.succeed(Option.none()),
        resolve: (scope, attemptId) =>
          Effect.sync(() => {
            lookups += 1;
            return scope === "default" && attemptId === "h1" ? Option.some({ tool: send.name, account: "a1", record: committed }) : Option.none();
          }),
      }),
    );
    const reduced: Grant = {
      principal: { entry: "stdio", profile: "default" },
      selection: { kind: "namedAccounts" },
      tools: { kind: "all" },
      entries: [
        { kind: "account", account: "a1", integration: "site", level: "read", exceptions: [] },
        { kind: "account", account: "a2", integration: "site", level: "readWrite", exceptions: [] },
      ],
    };
    const observed = await Effect.runPromise(
      Effect.gen(function* () {
        const toolbox = yield* makeToolbox({ tools: yield* actionTools, resources: [] });
        const show = Effect.map(Effect.result(toolbox.dispatcher.dispatch({ tool: "ownmcp_attempt_show", input: { attemptId: "h1" } }).pipe(Effect.provideService(Principal, actingAs("default")))), outcome);
        const profiles = yield* Profiles;
        yield* profiles.setGrant(grantOf("default", "readWrite"));
        const granted = yield* show;
        const lookupsGranted = lookups;
        yield* profiles.setGrant(reduced);
        const denied = yield* show;
        return { granted, lookupsGranted, denied, lookupsDenied: lookups - lookupsGranted };
      }).pipe(Effect.provide(Layer.mergeAll(seams, layerProfiles(file)))),
    );
    expect(observed).toEqual({ granted: committed, lookupsGranted: 1, denied: "GrantDenied", lookupsDenied: 1 });
  });

  test("reads a committed write and a verified absence under the caller's write grant, denies without a lookup after a reduction, and denies a caller without a profile", async () => {
    const file = store();
    let lookups = 0;
    const seams = Layer.mergeAll(
      Layer.succeed(Accounts)({ current: Effect.succeed([{ kind: "account", account: "a1", integration: "site" }]) }),
      Layer.succeed(PlatformTools)({ current: Effect.succeed([send]) }),
      Layer.succeed(WriteJournal)({ resolve: () => Effect.succeed(Option.none()),
        find: (authority, intentId) =>
          Effect.sync(() => {
            lookups += 1;
            return authority.principal.profile === "default" && intentId === "k1" ? Option.some(committed) : Option.none();
          }),
      }),
    );
    const read = (intentId: string) => ({ tool: send.name, account: "a1", intentId });
    const asCaller = await served(file, actingAs("default"), seams, (client) =>
      Effect.gen(function* () {
        const profiles = yield* Profiles;
        yield* profiles.setGrant(grantOf("default", "readWrite"));
        const settled = outcome(yield* Effect.result(client["attempt show"](read("k1"))));
        const unused = outcome(yield* Effect.result(client["attempt show"](read("k9"))));
        const before = lookups;
        yield* profiles.setGrant(grantOf("default", "read"));
        const reduced = outcome(yield* Effect.result(client["attempt show"](read("k1"))));
        yield* profiles.setGrant(grantOf("default", "readWrite"));
        return { settled, unused, reduced, lookupsAfterReduction: lookups - before };
      }),
    );
    const withoutProfile = await served(file, owner, seams, (client) => Effect.map(Effect.result(client["attempt show"](read("k1"))), outcome));
    expect({ ...asCaller, withoutProfile }).toEqual({ settled: committed, unused: { state: "absent" }, reduced: "GrantDenied", lookupsAfterReduction: 0, withoutProfile: "GrantDenied" });
  });
});
