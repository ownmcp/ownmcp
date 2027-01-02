import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import type { Connected, Undone } from "@ownmcp.dev/actions/clients";
import { type DeviceAttempt, isListedAttempt } from "@ownmcp.dev/contracts/device-activity";
import type { CatalogError } from "@ownmcp.dev/contracts/errors";
import type { Grant } from "@ownmcp.dev/contracts/grant";
import { Deferred, Effect, Fiber, Layer, Result } from "effect";
import { type Client, connected } from "../test/actions-client.ts";
import { layerNoPlatform } from "../test/admission-seams.ts";
import { noEdit } from "../test/grants.ts";
import { scratch } from "../test/harness.ts";
import { layerActionsFor } from "./actions.ts";
import { ClientConfigurator, type Configurator } from "./clients/configurator.ts";
import { DeviceActivity, layerDeviceActivity } from "./device-activity.ts";
import { type ActionCaller, actingAs, layerProfiles, owner, stdio } from "./profiles.ts";
import { ShellControl } from "./supervised.ts";

const step = { kind: "add" as const, key: "mcp_servers.ownmcp", entry: "secret-entry-text", after: "Restart the program." };

const destination = "/home/secret-person/.codex/config.toml";

const applied: Connected = { state: "applied", receipt: "secret-receipt", destination, readiness: "unverified", next: "Restart the program." };

const byHand: Connected & Undone = { state: "client_managed", destination, reason: "no_qualified_operation", step };

const removed: Undone = { state: "removed", receipt: "secret-receipt", destination };

const configurator = (connect: Effect.Effect<Connected, CatalogError>, undo: Effect.Effect<Undone, CatalogError>): Configurator => ({ profilesIn: () => Effect.succeed({ named: [], unread: false }), formerProfilesIn: () => Effect.succeed({ named: [], unread: false }), registration: () => Effect.succeed({ state: "unknown" }), connect: () => connect, undo: () => undo, reconcile: Effect.void });

const working = configurator(Effect.succeed(applied), Effect.succeed(removed));

const installation = () => {
  const root = scratch("device-actions");
  const profiles = path.join(root, "data", "profiles.json");
  fs.mkdirSync(path.dirname(profiles));
  fs.writeFileSync(profiles, JSON.stringify({ profiles: [{ id: "default", desktopControl: true }, { id: "work", desktopControl: true }] }));
  return { profiles, record: path.join(root, "record", "activity.json") };
};

const shell: ShellControl = { present: true, autostart: Effect.succeed(false), setAutostart: Effect.succeed, updates: Effect.succeed(true), setUpdates: Effect.succeed, registry: Effect.never, refreshRegistry: Effect.never, need: () => Effect.void, busy: () => Effect.void, arrived: () => Effect.void, openFolder: () => Effect.never };

const served = <A, E>(place: ReturnType<typeof installation>, program: (client: Client) => Effect.Effect<A, E>, { caller = owner, setup = working }: { readonly caller?: ActionCaller; readonly setup?: Configurator } = {}) =>
  Effect.runPromise(
    Effect.scoped(Effect.flatMap(connected, program)).pipe(
      Effect.provide(layerActionsFor(caller).pipe(Layer.provideMerge(Layer.mergeAll(layerProfiles(place.profiles).pipe(Layer.provide(layerNoPlatform)), layerNoPlatform, layerDeviceActivity(place.record))))),
      Effect.provideService(ClientConfigurator, Effect.succeed(setup)),
      Effect.provideService(ShellControl, shell),
    ),
  );

const described = (attempts: ReadonlyArray<DeviceAttempt>) => attempts.filter(isListedAttempt).map(({ id: _id, at: _at, ...attempt }) => attempt);

const recordIn = (file: string) => Effect.runPromise(Effect.flatMap(DeviceActivity, ({ attempts }) => attempts).pipe(Effect.provide(layerDeviceActivity(file)))).then(described);

const grant: Grant = {
  principal: stdio("work"),
  selection: { kind: "allAccounts", defaultLevel: "readWrite" },
  newTools: "off",
  known: ["secret_tool"],
  entries: [{ kind: "account", account: "secret-account", integration: "site", level: "read", exceptions: ["secret_tool"] }],
};

const granted = (client: Client) => Effect.flatMap(client["client access"]({ principal: grant.principal }), ({ revision }) => client["client grant"]({ grant, expectedRevision: revision, edit: noEdit }));

const by = { kind: "owner", face: null } as const;

const selection = (letter: string) => `${letter.repeat(22)}.${letter.repeat(22)}`;

const everyAction = (client: Client) =>
  Effect.all([
    Effect.result(client["settings set"]({ autostart: true })),
    Effect.result(client["client group"]({ id: "work", desktopControl: false })),
    Effect.result(client["client recording"]({ id: "work", recording: false })),
    Effect.result(granted(client)),
    Effect.result(client["client connect"]({ client: "codex-cli", profile: "work" })),
    Effect.result(client["client undo"]({ client: "codex-cli" })),
    Effect.result(client["storage reclaim"]({ selections: [selection("A"), selection("B"), selection("A")] })),
  ]);

describe("the calls that change this device", () => {
  test("each leave one entry with their target and outcome, and none of the paths, receipts, steps, accounts, tools or levels", async () => {
    const place = installation();
    const listed = await served(place, (client) => Effect.andThen(everyAction(client), client["activity device"]({})));
    const file = fs.readFileSync(place.record, "utf8");
    expect({ listed: described(listed.attempts), leaked: ["secret", "readWrite", "site", "AAAA", "mcp_servers", "Restart"].filter((text) => file.includes(text)) }).toEqual({
      listed: [
        { by, action: "storage reclaim", target: null, asked: 2, outcome: { kind: "returned", completed: 0, remaining: 0, skipped: 2 } },
        { by, action: "client undo", target: "codex-cli", outcome: { kind: "returned", state: "removed" } },
        { by, action: "client connect", target: "codex-cli", profile: "work", outcome: { kind: "returned", state: "applied" } },
        { by, action: "client grant", target: stdio("work"), outcome: { kind: "saved" } },
        { by, action: "client recording", target: "work", wanted: false, outcome: { kind: "observed", value: false } },
        { by, action: "client group", target: "work", wanted: false, outcome: { kind: "observed", value: false } },
        { by, action: "settings set", target: "autostart", wanted: true, outcome: { kind: "observed", value: true } },
      ],
      leaked: [],
    });
  });

  test("name the error that the call returned, and why a step is left to the user", async () => {
    const place = installation();
    const setup = configurator(Effect.succeed(byHand), Effect.fail({ _tag: "ClientRegistrationChanged", receipt: "secret-receipt" }));
    const outcomes = await served(
      place,
      (client) =>
        Effect.gen(function* () {
          yield* Effect.result(client["client group"]({ id: "ghost", desktopControl: true }));
          yield* Effect.result(client["client grant"]({ grant, expectedRevision: "old", edit: noEdit }));
          yield* Effect.result(client["client connect"]({ client: "codex-cli" }));
          yield* Effect.result(client["client undo"]({ client: "codex-cli" }));
          return described((yield* client["activity device"]({})).attempts).map(({ action, target, outcome }) => [action, target, outcome]);
        }),
      { setup },
    );
    expect(outcomes).toEqual([
      ["client undo", "codex-cli", { kind: "returned", state: "entry_left" }],
      ["client connect", "codex-cli", { kind: "returned", state: "client_managed", reason: "no_qualified_operation" }],
      ["client grant", stdio("work"), { kind: "failed", error: "SettingsConflict" }],
      ["client group", "ghost", { kind: "failed", error: "InputInvalid" }],
    ]);
  });

  test("name the assistant whose storage renew is denied, with and without a store", async () => {
    const place = installation();
    fs.writeFileSync(place.profiles, JSON.stringify({ profiles: [{ id: "work", desktopControl: true }] }));
    const answers = await served(place, (client) => Effect.all([client["storage renew"]({}), client["storage renew"]({ store: "journal" }), client["storage renew"]({ store: "registrations" }), client["storage check"]({})].map((call) => Effect.match(Effect.asVoid<unknown, { readonly _tag: string }, never>(call), { onFailure: ({ _tag }) => _tag, onSuccess: () => "answered" }))), { caller: actingAs("work") });
    expect({ answers, listed: await recordIn(place.record) }).toEqual({
      answers: ["GrantDenied", "GrantDenied", "GrantDenied", "GrantDenied"],
      listed: (["registrations", "journal"] as const).map((target) => ({ by: { kind: "assistant", profile: "work" }, action: "storage renew", target, outcome: { kind: "failed", error: "GrantDenied" } })),
    });
  });

  test("name the assistant whose storage reclaim is denied, for the owner to read", async () => {
    const place = installation();
    fs.writeFileSync(place.profiles, JSON.stringify({ profiles: [{ id: "work", desktopControl: false }] }));
    const answer = await served(place, (client) => Effect.result(client["storage reclaim"]({ selections: [selection("A")] })), { caller: actingAs("work") });
    expect({ answer: Result.isFailure(answer) ? answer.failure._tag : "answered", listed: await recordIn(place.record) }).toEqual({
      answer: "GrantDenied",
      listed: [{ by: { kind: "assistant", profile: "work" }, action: "storage reclaim", target: null, asked: 1, outcome: { kind: "failed", error: "GrantDenied" } }],
    });
  });

  test("read failed when the change could not be saved", async () => {
    const place = installation();
    const data = path.dirname(place.profiles);
    const outcomes = await served(place, (client) =>
      Effect.gen(function* () {
        const { revision } = yield* client["client access"]({ principal: grant.principal });
        fs.rmSync(data, { recursive: true });
        fs.writeFileSync(data, "");
        yield* Effect.result(client["client group"]({ id: "work", desktopControl: false }));
        yield* Effect.result(client["client grant"]({ grant, expectedRevision: revision, edit: noEdit }));
        return (yield* client["activity device"]({})).attempts.filter(isListedAttempt).map(({ action, outcome }) => [action, outcome]);
      }),
    );
    expect(outcomes).toEqual([
      ["client grant", { kind: "failed", error: "NotSaved" }],
      ["client group", { kind: "failed", error: "NotSaved" }],
    ]);
  });

  test("are in the file before the change is made, so an engine that ends during it leaves an unknown outcome", async () => {
    const place = installation();
    const [reached, release] = [Deferred.makeUnsafe<void>(), Deferred.makeUnsafe<void>()];
    const during = await served(
      place,
      (client) =>
        Effect.gen(function* () {
          const call = yield* Effect.forkChild(client["client connect"]({ client: "codex-cli" }), { startImmediately: true });
          yield* Deferred.await(reached);
          const stored = yield* Effect.promise(() => recordIn(place.record));
          yield* Deferred.succeed(release, undefined);
          yield* Fiber.join(call);
          return stored;
        }),
      { setup: configurator(Effect.as(Effect.andThen(Deferred.succeed(reached, undefined), Deferred.await(release)), applied), Effect.succeed(removed)) },
    );
    expect(during).toEqual([{ by, action: "client connect", target: "codex-cli", profile: "codex-cli", outcome: { kind: "unknown" } }]);
  });

  test("do their work and answer when the record cannot be written", async () => {
    const place = installation();
    fs.writeFileSync(path.dirname(place.record), "");
    const answers = await served(place, (client) => Effect.map(everyAction(client), (results) => results.map(({ _tag }) => _tag)));
    const stored = JSON.parse(fs.readFileSync(place.profiles, "utf8")) as { readonly profiles: ReadonlyArray<{ readonly id: string; readonly desktopControl: boolean }>; readonly grants: ReadonlyArray<Grant> };
    expect({ answers, group: stored.profiles.find(({ id }) => id === "work")?.desktopControl, grant: stored.grants.find(({ principal }) => principal.profile === "work")?.newTools }).toEqual({ answers: Array.from({ length: 7 }, () => "Success"), group: false, grant: "off" });
  });

  test("share the bound of 100 per caller across the actions", async () => {
    const place = installation();
    const listed = await served(place, (client) =>
      Effect.gen(function* () {
        for (const autostart of Array.from({ length: 60 }, () => true)) yield* client["settings set"]({ autostart });
        for (const desktopControl of Array.from({ length: 60 }, () => true)) yield* client["client group"]({ id: "work", desktopControl });
        return (yield* client["activity device"]({})).attempts.map(({ action }) => action);
      }),
    );
    expect([listed.length, listed.filter((action) => action === "client group").length]).toEqual([100, 60]);
  });

  test("stay readable from a file that holds autostart attempts alone", async () => {
    const place = installation();
    fs.mkdirSync(path.dirname(place.record));
    const stored = { attempts: [{ id: "one", at: "2026-12-23T03:00:00.000Z", by: { kind: "owner", face: "command" }, action: "settings set", target: "autostart", wanted: true, outcome: { kind: "refused" } }] };
    fs.writeFileSync(place.record, JSON.stringify(stored));
    expect(await recordIn(place.record)).toEqual([{ by: { kind: "owner", face: "command" }, action: "settings set", target: "autostart", wanted: true, outcome: { kind: "refused" } }]);
  });
});
