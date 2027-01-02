import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import type { AttemptedBy } from "@ownmcp.dev/contracts/device-activity";
import type { CatalogError } from "@ownmcp.dev/contracts/errors";
import type { Grant } from "@ownmcp.dev/contracts/grant";
import { type CurrentTool, registrationOf, scopeOf } from "@ownmcp.dev/core/grant";
import { DateTime, Effect, Layer, Logger, Option, Result } from "effect";
import { type Client, connected } from "../test/actions-client.ts";
import { accountsOf } from "../test/admission-seams.ts";
import { noEdit, regranted } from "../test/grants.ts";
import { scratch } from "../test/harness.ts";
import { classMaximum, withStores } from "../test/settings-stores.ts";
import { actionTools, layerActionsFor } from "./actions.ts";
import { Installed } from "./accounts.ts";
import { type AdmissionServices, PlatformTools, WriteHistory, WriteJournal } from "./admission.ts";
import { DeviceActivity, layerDeviceActivity, observedOrRefused } from "./device-activity.ts";
import { type ActionCaller, actingAs, freshGrant, layerProfiles, owner, Principal, stdio } from "./profiles.ts";
import { SettingsStores } from "./settings.ts";

const registration = { issuer: "https://studio.tail1234.ts.net", clientId: "A".repeat(22) };

const principal = { entry: "tailscale", ...registration } as const;

const scope: string = scopeOf(Result.getOrThrow(registrationOf(registration)));

const names = (text: string) => text.includes("tail1234") || text.includes(registration.clientId);

const send: CurrentTool = { name: "site_message_send", effect: "write", integration: "site" };

const settledAt = Date.parse("2026-12-10T09:00:00.000Z");

const record = { state: "committed", receipt: "r-1", value: null, continuation: null } as const;

const accounts = accountsOf([{ kind: "account", account: "a1", integration: "site" }]);

const known = Effect.succeed([{ account: "a1", integration: "site", number: 1, placement: "device", state: "active" as const }]);

const seams = Layer.mergeAll(
  accounts,
  Layer.succeed(PlatformTools)({ current: Effect.succeed([send]) }),
  Layer.succeed(Installed)({ known, ever: known, integrationOf: () => Option.none(), formerly: () => Option.none(), usable: () => [], withoutAccounts: () => [] }),
  Layer.succeed(WriteJournal)({
    renewedAt: Effect.succeed(undefined),
    emptiedAt: () => Effect.succeed(undefined),
    find: (authority) => Effect.succeed(scopeOf(authority.principal) === scope ? Option.some({ id: "h1", tool: send.name, record, settledAt }) : Option.none()),
    resolve: (held) => Effect.succeed(held === scope ? Option.some({ id: "h1", tool: send.name, record, settledAt, account: "a1" }) : Option.none()),
    list: (authority) => Effect.succeed(scopeOf(authority.principal) === scope ? [{ attemptId: "h1", state: "committed" as const }] : []),
  }),
  Layer.succeed(WriteHistory)({ page: () => Effect.succeed({ writes: [scope, "tailscale/elsewhere"].map((held, at) => ({ attemptId: `h${at + 1}`, state: "committed" as const, tool: send.name, account: "a1", scope: held, at: settledAt, settledAt })), cursor: null }) }),
);

const grant: Grant = freshGrant(principal);

const asked = <A>(call: Effect.Effect<A, CatalogError>) => Effect.map(Effect.result(call), Result.match({ onFailure: (error): CatalogError | A => error, onSuccess: (answer): CatalogError | A => answer }));

const classOf = (answer: object) => ("_tag" in answer ? answer._tag : "answered");

const served = async <A>(use: (as: (caller: ActionCaller) => Effect.Effect<Client, never, AdmissionServices | import("effect").Scope.Scope>) => Effect.Effect<A, CatalogError, AdmissionServices | import("effect").Scope.Scope>) => {
  const directory = scratch("registration");
  const profiles = path.join(directory, "profiles.json");
  fs.writeFileSync(profiles, JSON.stringify({ profiles: [{ id: "default", desktopControl: true }], grants: [freshGrant(stdio("default")), grant, grant, freshGrant(stdio("ghost"))] }));
  const lines: Array<string> = [];
  const logger = Logger.layer([Logger.make(({ message, cause }) => void lines.push(`${String(message)} ${JSON.stringify(cause)}`))]);
  const by: AttemptedBy = { kind: "registration", ...registration };
  const answer = await Effect.runPromise(
    withStores(path.join(directory, "settings.sqlite"), (stores, settings) =>
      Effect.scoped(
        Effect.gen(function* () {
          const target = { account: "a1", key: "class", name: "message" } as const;
          yield* stores.limits.set({ ...target, limit: classMaximum - 1, expectedRevision: (yield* stores.limits.show(target)).revision }, { principal: scope, entry: "tailscale" });
          const activity = yield* DeviceActivity;
          yield* activity.recorded(by, Effect.succeed(true), observedOrRefused, (outcome) => ({ action: "settings set", target: "autostart", wanted: true, outcome }));
          return yield* use((caller) => Effect.provide(connected, layerActionsFor(caller)));
        }).pipe(Effect.provideService(SettingsStores, settings)),
      ).pipe(Effect.provide(Layer.mergeAll(seams, layerProfiles(profiles).pipe(Layer.provide(seams)), layerDeviceActivity(path.join(directory, "activity.json"))).pipe(Layer.provideMerge(logger)))),
    ),
  );
  return { answer, lines };
};

const everyRead = (client: Client) =>
  Effect.all({
    "attempt show": asked(client["attempt show"]({ attemptId: "h1" })),
    "attempt show by intent": asked(client["attempt show"]({ tool: send.name, account: "a1", intentId: "k1" })),
    "attempt list": asked(client["attempt list"]({ tool: send.name, account: "a1" })),
    "attempt check": asked(client["attempt check"]({ attemptId: "h1" })),
    "activity list": asked(client["activity list"]({ account: "a1" })),
    "activity writes": asked(client["activity writes"]({})),
    "activity device": asked(client["activity device"]({})),
    "client list": asked(client["client list"]({})),
    "client access": asked(client["client access"]({ principal })),
    "client grant": asked(client["client grant"]({ grant, expectedRevision: "", edit: noEdit })),
  });

describe("a registration that this device knows", () => {
  test("is named to the owner as the writer of its writes, changes and attempts, and a scope of no principal is no profile", async () => {
    const { answer } = await served((as) =>
      Effect.gen(function* () {
        const client = yield* as(owner);
        const [writes, changes, device] = [yield* client["activity writes"]({}), yield* client["activity list"]({ account: "a1" }), yield* client["activity device"]({})];
        return { writes: writes.writes.map(({ by }) => by), changes: changes.changes.map(({ by }) => by), device: device.attempts.map(({ by }) => by) };
      }),
    );
    expect(answer).toEqual({ writes: [principal, { entry: "unknown" }], changes: [{ kind: "registration", ...registration }], device: [{ kind: "registration", ...registration }] });
  });

  test("is named in no answer to another assistant and in no line of the log", async () => {
    const { answer, lines } = await served((as) =>
      Effect.gen(function* () {
        const mcpTools = (yield* actionTools).map(({ definition }) => definition.name);
        return { answers: yield* Effect.flatMap(as(actingAs("default")), everyRead), mcpTools };
      }),
    );
    const { answers, mcpTools } = answer;
    expect(Object.entries(answers).filter(([, given]) => names(JSON.stringify(given)))).toEqual([]);
    expect(Object.fromEntries(Object.entries(answers).map(([name, given]) => [name, classOf(given)]))).toEqual({
      "attempt show": "answered",
      "attempt show by intent": "answered",
      "attempt list": "answered",
      "attempt check": "answered",
      "activity list": "answered",
      "activity writes": "GrantDenied",
      "activity device": "GrantDenied",
      "client list": "answered",
      "client access": "InputInvalid",
      "client grant": "InputInvalid",
    });
    expect([answers["attempt show"], answers["attempt show by intent"], answers["attempt list"], answers["attempt check"]]).toEqual([{ state: "absent" }, { state: "absent" }, { attempts: [] }, { state: "absent" }]);
    expect(answers["activity list"]).toMatchObject({ changes: [{ by: { kind: "otherAssistant" } }] });
    expect(["attempt_show", "attempt_list", "attempt_check", "activity_list", "activity_writes", "activity_device", "client_list", "client_access", "client_grant"].filter((name) => mcpTools.includes(`ownmcp_${name}`))).toEqual(["attempt_show", "attempt_list", "attempt_check", "activity_list", "client_list"]);
    expect({ lines: lines.length, naming: lines.filter(names) }).toEqual({ lines: 2, naming: [] });
  });

  test("gets no access from the owner, who reads the refused field and no issuer", async () => {
    const { answer } = await served((as) =>
      Effect.gen(function* () {
        const client = yield* as(owner);
        return [yield* asked(client["client access"]({ principal })), yield* asked(client["client grant"]({ grant, expectedRevision: "", edit: noEdit }))];
      }),
    );
    expect(answer.map((error) => ("paths" in error ? [error._tag, error.paths] : error))).toEqual([["InputInvalid", ["/principal"]], ["InputInvalid", ["/grant/principal"]]]);
    expect(answer.filter((error) => names(JSON.stringify(error)))).toEqual([]);
  });
});
