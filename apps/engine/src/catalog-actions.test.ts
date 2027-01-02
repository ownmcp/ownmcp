import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { accountList, integrationActions } from "@ownmcp.dev/actions/registry";
import type { Grant, IntegrationActions } from "@ownmcp.dev/contracts/grant";
import { calling, cameBefore, hinted } from "@ownmcp.dev/core/call-order";
import { traceOf } from "@ownmcp.dev/core/log";
import type { ToolDefinition } from "@ownmcp.dev/core/tool";
import { type CompiledRecipe, validateRecipe } from "@ownmcp.dev/format/document";
import { Cause, Deferred, Effect, Exit, Fiber, Layer, Option, Result, Schema } from "effect";
import { type Client, connected } from "../test/actions-client.ts";
import { accountsOf, layerNoPlatform } from "../test/admission-seams.ts";
import { scratch } from "../test/harness.ts";
import { Installed, type Known, toolsOf } from "./accounts.ts";
import { recipeProvider } from "./offered.ts";
import { layerActionsFor } from "./actions.ts";
import { showIntegrationActions } from "./catalog-actions.ts";
import { runTool } from "./catalog-projection.ts";
import { PlatformDispatcher } from "./dispatch.ts";
import { type ActionCaller, actingAs, layerProfiles, owner } from "./profiles.ts";
import { ShellControl } from "./supervised.ts";

type Node = { [name: string]: unknown };

const source = fs.readFileSync(new URL("../../../fixtures/site/recipe/recipe.json", import.meta.url), "utf8");
const at = (node: Node, ...keys: ReadonlyArray<string>) => keys.reduce<Node>((current, key) => current[key] as Node, node);
const recipeWith = (edit: (document: Node) => void): CompiledRecipe => {
  const document = JSON.parse(source) as Node;
  edit(document);
  return Result.getOrThrow(validateRecipe(new TextEncoder().encode(JSON.stringify(document))));
};

const site = "http://127.0.0.1:8787";
const transport = "http://127.0.0.1:8788";

const plain = recipeWith(() => {});

const classified = recipeWith((document) => {
  at(document, "operations", "sendMessage").origin = transport;
  at(document, "operations", "sendMessage").invalidates = [{ entity: "conversation", key: "conversation" }, { entity: "message", key: "conversation" }];
  at(document, "tools", "send_message").group = "Messages";
  at(document, "entities", "conversation").label = "Conversation";
});

const hidingGrant: Grant = {
  principal: { entry: "stdio", profile: "default" },
  selection: { kind: "allAccounts", defaultLevel: "read" },
  newTools: "off",
  known: ["whoami"],
  entries: [{ kind: "account", account: "a1", integration: "site", level: "read", exceptions: ["send_message", "read_conversation"] }],
};

const store = (grants: ReadonlyArray<Grant>) => {
  const file = path.join(scratch("catalog-actions"), "profiles.json");
  fs.writeFileSync(file, JSON.stringify({ profiles: [{ id: "default", desktopControl: true }, { id: "work", desktopControl: true }], grants }));
  return file;
};

const logo = fs.readFileSync(new URL("../../../fixtures/site/recipe/icon.svg", import.meta.url), "utf8");

const installed = (known: ReadonlyArray<Known>, recipes: Readonly<Record<string, CompiledRecipe>>) =>
  Layer.succeed(Installed)({
    known: Effect.succeed(known),
    ever: Effect.succeed(known),
    integrationOf: (integration) => Option.map(Option.fromUndefinedOr(Object.hasOwn(recipes, integration) ? recipes[integration] : undefined), (recipe) => recipeProvider(integration, recipe, logo)),
    formerly: (integration) => Option.map(Option.fromUndefinedOr(Object.hasOwn(recipes, integration) ? recipes[integration] : undefined), (recipe) => ({ name: recipe.document.name, tools: toolsOf(integration, recipe) })),
    usable: () => [], withoutAccounts: () => [],
  });

const served = <A, E>(caller: ActionCaller, grants: ReadonlyArray<Grant>, catalog: Layer.Layer<never>, program: (client: Client) => Effect.Effect<A, E>) => {
  const seams = Layer.mergeAll(layerNoPlatform, accountsOf([{ kind: "account", account: "a1", integration: "site" }]));
  const layer = Layer.mergeAll(layerActionsFor(caller).pipe(Layer.provide(seams)), layerProfiles(store(grants)).pipe(Layer.provide(seams)));
  return Effect.runPromise(Effect.scoped(Effect.flatMap(connected, program)).pipe(Effect.provide(Layer.merge(layer, catalog))));
};

test("a recipe that does not summarize leaves the class of its failure in the log text", async () => {
  const vast = recipeWith((document) => {
    at(document, "tools", "list_conversation_details", "task").cap = Number.MAX_SAFE_INTEGER;
  });
  const exit = await Effect.runPromiseExit(showIntegrationActions({ integration: "site" }).pipe(Effect.provide(installed([], { site: vast }))));
  expect(Exit.isFailure(exit) && traceOf(Cause.squash(exit.cause))).toBe("The recipe does not summarize, caused by CountOverflow");
});

const wire = <S extends Schema.Codec<unknown, unknown>>(schema: S, value: S["Type"]): S["Type"] =>
  Schema.decodeUnknownSync(schema)(JSON.parse(JSON.stringify(Schema.encodeUnknownSync(schema)(value, { onExcessProperty: "error" }))), { onExcessProperty: "error" });

const actionsOf = (recipe: CompiledRecipe, integration = "site") =>
  served(owner, [hidingGrant], installed([{ account: "a1", integration: "site", number: 1, placement: "device", state: "active" }], { site: recipe }), (client) =>
    Effect.map(client["integration actions"]({ integration }), (answer) => wire(integrationActions.successSchema, answer)),
  );

const byName = (answer: IntegrationActions, name: string) => answer.actions.find((action) => action.name === name);

describe("integration actions", () => {
  test("reports effect, origins, group and entity kinds per action, lists actions the grant hides, and carries no method or route", async () => {
    const answer = await actionsOf(classified);
    expect({ integration: answer.integration, label: answer.label, logo: answer.logo }).toStrictEqual({ integration: "site", label: "Fixture site", logo });
    expect(byName(answer, "send_message")).toStrictEqual({
      name: "send_message",
      effect: "write",
      origins: [site, transport],
      group: "Messages",
      entities: [{ id: "conversation", label: "Conversation" }, { id: "message" }],
    });
    expect(byName(answer, "read_conversation")).toStrictEqual({ name: "read_conversation", effect: "read", origins: [site], entities: [{ id: "conversation", label: "Conversation" }, { id: "message" }] });
    expect(answer.actions.map(({ name }) => name)).toEqual(Object.keys(classified.document.tools).toSorted());
    expect([...new Set(answer.actions.flatMap((action) => Object.keys(action)))].toSorted()).toEqual(["effect", "entities", "group", "name", "origins"]);
  });

  test("names the second origin of a write role moved there", async () => {
    expect(byName(await actionsOf(classified), "send_message")?.origins).toEqual([site, transport]);
  });

  test("leaves group and label absent for a recipe without them", async () => {
    const answer = await actionsOf(plain);
    expect(byName(answer, "send_message")).toStrictEqual({ name: "send_message", effect: "write", origins: [site], entities: [{ id: "conversation" }, { id: "message" }] });
  });

  test("refuses an integration without a recipe at its field", async () => {
    const refused = await served(owner, [], installed([], { site: plain }), (client) => Effect.flip(client["integration actions"]({ integration: "other" })));
    expect(refused._tag === "InputInvalid" ? refused.paths : refused._tag).toEqual(["/integration"]);
  });
});

const accounts: ReadonlyArray<Known> = [
  { account: "s-b", integration: "site", number: 2, placement: "device", state: "paused" },
  { account: "o-1", integration: "other", number: 1, placement: "device", state: "active" },
  { account: "s-c", integration: "site", number: 10, placement: "cloud", state: "unsupported" },
  { account: "s-a", integration: "site", number: 3, placement: "device", state: "disconnected" },
];

const listed = (caller: ActionCaller, grants: ReadonlyArray<Grant>) =>
  served(caller, grants, installed(accounts, { site: plain }), (client) => Effect.map(client["account list"]({}), (answer) => wire(accountList.successSchema, answer)));

describe("account list", () => {
  test("lists the accounts of every integration by integration, then number, each with its placement, its state and whether its integration is installed", async () => {
    expect(await listed(owner, [])).toStrictEqual({
      accounts: [
        { selector: "o-1", label: "other 1", integration: "other", executionPlacement: "device", state: "active", integrationInstalled: false },
        { selector: "s-b", label: "Fixture site 2", integration: "site", executionPlacement: "device", state: "paused", integrationInstalled: true },
        { selector: "s-a", label: "Fixture site 3", integration: "site", executionPlacement: "device", state: "disconnected", integrationInstalled: true },
        { selector: "s-c", label: "Fixture site 10", integration: "site", executionPlacement: "cloud", state: "unsupported", integrationInstalled: true },
      ],
    });
  });

  test("lists to a client only the accounts that its grant opens at read or read and write", async () => {
    const entry = (account: string, level: "none" | "read") => ({ kind: "account" as const, account, integration: "site", level, exceptions: [] });
    const named: Grant = { principal: { entry: "stdio", profile: "work" }, selection: { kind: "namedAccounts" }, newTools: "level", known: [], entries: [entry("s-b", "none"), entry("s-a", "read")] };
    expect(await listed(actingAs("work"), [named])).toStrictEqual({ accounts: [{ selector: "s-a", label: "Fixture site 3", integration: "site", executionPlacement: "device", state: "disconnected", integrationInstalled: true }] });
  });
});

const shell: ShellControl = { present: true, autostart: Effect.succeed(false), setAutostart: Effect.succeed, updates: Effect.succeed(true), setUpdates: Effect.succeed, registry: Effect.never, refreshRegistry: Effect.never, need: () => Effect.void, busy: () => Effect.void, arrived: () => Effect.void, openFolder: () => Effect.never };

const effective = (caller: ActionCaller, grants: ReadonlyArray<Grant>, selected: ReadonlyArray<string>) =>
  served(caller, grants, Layer.merge(installed([...accounts, { account: "s-d", integration: "site", number: 11, placement: "device", state: "signedOut" }, { account: "s-e", integration: "site", number: 12, placement: "device", state: "deleting" }, { account: "s-f", integration: "site", number: 13, placement: "device", state: "checkpoint" }, { account: "s-g", integration: "site", number: 14, placement: "device", state: "active" }, { account: "o-2", integration: "other", number: 2, placement: "device", state: "paused" }], { site: plain }), Layer.succeed(ShellControl)(shell)), (client) =>
    Effect.forEach(selected, (account) =>
      Effect.map(
        Effect.result(client["settings show"]({ effectiveFor: { _tag: "account", account } })),
        (result) => {
          if (Result.isFailure(result)) return "paths" in result.failure ? [result.failure._tag, result.failure.paths] : result.failure._tag;
          const shown = result.success.effective;
          return shown?.state === "blocked" ? shown.source : shown?.state;
        },
      ),
    ),
  );

describe("settings show for one account", () => {
  test("says for each state of an account whether its site tools are available, and why not", async () => {
    expect(await effective(owner, [], ["s-g", "s-b", "s-f", "s-d", "s-a", "s-e", "s-c", "gone"])).toEqual(["available", "account_paused", "account_checkpoint", "signed_out", "account_disconnected", "account_deleting", "account_unsupported", ["InputInvalid", ["/effectiveFor/account"]]]);
  });

  test("names the missing integration of an active account, and the state of a paused one first", async () => {
    expect(await effective(owner, [], ["o-1", "o-2"])).toEqual(["integration_not_installed", "account_paused"]);
  });

  test("answers a client for the accounts of its grant alone, an account outside it like an absent one", async () => {
    const entry = (account: string, level: "none" | "read") => ({ kind: "account" as const, account, integration: "site", level, exceptions: [] });
    const named: Grant = { principal: { entry: "stdio", profile: "work" }, selection: { kind: "namedAccounts" }, newTools: "level", known: [], entries: [entry("s-b", "read"), entry("s-d", "none")] };
    expect(await effective(actingAs("work"), [named], ["s-b", "s-d", "o-1", "gone"])).toEqual(["account_paused", "GrantDenied", "GrantDenied", "GrantDenied"]);
  });
});

describe("tool call", () => {
  const described = { name: "tool", description: "Calls the site.", input: Schema.Struct({}), output: Schema.Struct({ id: Schema.String }) };
  const write: ToolDefinition = { ...described, annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true }, journaled: true };
  const read: ToolDefinition = { ...described, annotations: { readOnlyHint: true } };

  const called = (definition: ToolDefinition, attemptId?: string) =>
    Effect.runPromiseExit(
      runTool(owner, { tool: "tool", input: {}, intentId: "k1" }).pipe(
        Effect.provideService(PlatformDispatcher, {
          definitionOf: () => Effect.succeedSome(definition),
          refusalOf: () => Effect.succeed({ _tag: "GrantDenied" }),
          check: () => Effect.void,
          call: () => Effect.succeed({ value: { message: "m-1" }, ...(attemptId === undefined ? {} : { attemptId }) }),
        }),
      ),
    );

  test("counts a call that still looks up its tool as made before the answer another call gets meanwhile", async () => {
    const seen = await Effect.runPromise(
      calling(() => Effect.never).pipe(
        Effect.raceFirst(
          Effect.gen(function* () {
            const answers: Array<boolean> = [];
            const found = yield* Deferred.make<void>();
            const second = runTool(owner, { tool: "tool", input: {}, intentId: "k2" }).pipe(
              Effect.provideService(PlatformDispatcher, {
                definitionOf: () => Effect.andThen(Deferred.await(found), Effect.succeedSome(write)),
                refusalOf: () => Effect.succeed({ _tag: "GrantDenied" }),
                check: () => Effect.void,
                call: () => calling((call) => Effect.sync(() => {
                  answers.push(cameBefore(call, "lookup", "scope"));
                  return { value: { id: "m-1" } };
                })),
              }),
            );
            const waiting = yield* Effect.forkChild(second, { startImmediately: true });
            yield* calling((call) => Effect.sync(() => hinted(call, "lookup", "scope")));
            yield* Deferred.succeed(found, undefined);
            yield* Fiber.join(waiting);
            yield* second;
            return answers;
          }),
        ),
      ),
    );
    expect(seen).toEqual([true, false]);
  });

  test("answers a write whose result does not fit its schema with OutcomeUnknown, and ends such a read as a defect", async () => {
    const [written, seen] = [await called(write, "h1"), await called(read)];
    expect(written).toEqual(Exit.fail({ _tag: "OutcomeUnknown" }));
    expect(Exit.isFailure(seen) && Cause.hasDies(seen.cause)).toBe(true);
  });
});
