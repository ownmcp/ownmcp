import { describe, expect, test } from "bun:test";
import path from "node:path";
import type { Rule } from "@ownmcp.dev/contracts/schedule";
import { localOwner } from "@ownmcp.dev/core/schedule-store";
import { Effect, Layer, Option, type Schema } from "effect";
import { accountsOf } from "../test/admission-seams.ts";
import { scratch } from "../test/harness.ts";
import { withStores } from "../test/settings-stores.ts";
import { Installed, type Known } from "./accounts.ts";
import { exportSettings, importSettings } from "./portable-settings.ts";
import { actingAs, owner, Principal } from "./profiles.ts";
import { type Settings, SettingsStores } from "./settings.ts";

const account = "a1";

const gone = "a2";

const known = Effect.succeed<ReadonlyArray<Known>>([
  { account, integration: "site", number: 1, placement: "device", state: "active" },
  { account: gone, integration: "site", number: 2, placement: "device", state: "disconnected" },
]);

const seams = Layer.merge(accountsOf([{ kind: "account", account, integration: "site" }]), Layer.succeed(Installed)({ known, ever: known, integrationOf: () => Option.none(), formerly: () => Option.none(), usable: () => [], withoutAccounts: () => [] }));

const monday: Rule = { weekdays: ["monday"], start: "09:00", end: "16:00", zone: "Europe/Berlin", interval: 1, anchor: "2027-01-04" };

const file: Schema.JsonObject = {
  format: "ownmcp-settings",
  version: 1,
  accounts: [
    {
      account,
      integration: "site",
      label: "site 1",
      limits: [{ key: "class", name: "message", limit: 9 }, { key: "class", name: "read", limit: 9 }],
      schedule: { on: true, closedDates: [], rules: [{ ...monday }] },
    },
  ],
};

describe("settings import", () => {
  test("skips a limit and a schedule that change between its read and its write, keeps the newer values and applies the limit beside them", async () => {
    const message = { account, key: "class", name: "message" } as const;
    const seen = await Effect.runPromise(
      withStores(path.join(scratch("portable-settings"), "settings.sqlite"), (stores, settings) => {
        let byHand = 0;
        const meanwhile = Effect.gen(function* () {
          const { limit, revision } = yield* stores.limits.show(message);
          byHand = limit === 7 ? 8 : 7;
          yield* stores.limits.set({ ...message, limit: byHand, expectedRevision: revision }, localOwner);
          const schedule = yield* stores.schedule.show(account);
          yield* stores.schedule.replace({ account, rules: [], on: !schedule.on, expectedRevision: schedule.revision }, localOwner);
        }).pipe(Effect.orDie);
        const use: Settings["use"] = (account, work) => Effect.tap(settings.use(account, work), () => meanwhile);
        return Effect.gen(function* () {
          const imported = yield* importSettings(file).pipe(Effect.provideService(SettingsStores, { ...settings, use }));
          return { outcomes: imported.accounts[0]?.items.map(({ outcome }) => ("reason" in outcome ? outcome.reason : outcome.status)), kept: (yield* stores.limits.show(message)).limit === byHand, rules: (yield* stores.schedule.show(account)).rules };
        }).pipe(Effect.provideService(Principal, owner), Effect.provide(seams));
      }),
    );
    expect(seen).toEqual({ outcomes: ["conflict", "applied", "conflict"], kept: true, rules: [] });
  });

  test("writes nothing after the store locked once, also when it opens again at once, and keeps what it applied", async () => {
    const seen = await Effect.runPromise(
      withStores(path.join(scratch("portable-settings-locked"), "settings.sqlite"), (stores, settings) => {
        let uses = 0;
        const use: Settings["use"] = (account, work) => (++uses === 3 ? Effect.fail({ _tag: "StoreLocked" as const }) : settings.use(account, work));
        return Effect.gen(function* () {
          const imported = yield* importSettings(file).pipe(Effect.provideService(SettingsStores, { ...settings, use }));
          return { outcomes: imported.accounts[0]?.items.map(({ outcome }) => ("reason" in outcome ? outcome.reason : outcome.status)), saved: yield* stores.limits.saved(account), schedule: yield* stores.schedule.saved(account) };
        }).pipe(Effect.provideService(Principal, owner), Effect.provide(seams));
      }),
    );
    expect(seen).toEqual({ outcomes: ["applied", "storeLocked", "storeLocked"], saved: [{ key: "class", name: "message", limit: 9 }], schedule: Option.none() });
  });

  test("refuses a file with a time zone it does not know, names its place and imports nothing", async () => {
    const elsewhere = { ...file, accounts: [{ account, integration: "site", label: "site 1", limits: [{ key: "class", name: "message", limit: 9 }], schedule: { on: true, closedDates: [], rules: [{ ...monday, zone: "Mars/Olympus" }] } }] };
    const seen = await Effect.runPromise(
      withStores(path.join(scratch("portable-settings-zone"), "settings.sqlite"), (stores, settings) =>
        Effect.gen(function* () {
          const refused = yield* Effect.flip(importSettings(elsewhere));
          return { refused: "paths" in refused ? { tag: refused._tag, paths: refused.paths, text: refused.details[0]?.text } : refused, saved: yield* stores.limits.saved(account) };
        }).pipe(Effect.provideService(SettingsStores, settings), Effect.provideService(Principal, owner), Effect.provide(seams)),
      ),
    );
    expect(seen).toEqual({
      refused: { tag: "InputInvalid", paths: ["/accounts/0/schedule/rules/0/zone"], text: "The file differs from what settings export writes, so nothing was imported. Correct the named place, then import it again." },
      saved: [],
    });
  });

  test("and settings export leave out an account that is no longer connected", async () => {
    const other = { ...file, accounts: [{ account: gone, integration: "site", label: "site 2", limits: [{ key: "class", name: "message", limit: 9 }] }] };
    const seen = await Effect.runPromise(
      withStores(path.join(scratch("portable-settings-gone"), "settings.sqlite"), (_, settings) =>
        Effect.gen(function* () {
          return { exported: (yield* exportSettings).accounts.map((held) => held.account), imported: (yield* importSettings(other)).accounts };
        }).pipe(Effect.provideService(SettingsStores, settings), Effect.provideService(Principal, owner), Effect.provide(seams)),
      ),
    );
    expect(seen).toEqual({
      exported: [account],
      imported: [{ account: gone, label: "site 2", items: [{ setting: "limit", key: "class", name: "message", outcome: { status: "skipped", reason: "unknownAccount" } }], accountsHere: [{ account, label: "site 1" }] }],
    });
  });

  test("and settings export end with GrantDenied for an assistant", async () => {
    const answers = await Effect.runPromise(
      Effect.all([Effect.flip(Effect.asVoid(exportSettings)), Effect.flip(Effect.asVoid(importSettings(file)))]).pipe(Effect.provideService(Principal, actingAs("default")), Effect.provide(seams)),
    );
    expect(answers).toEqual([{ _tag: "GrantDenied" }, { _tag: "GrantDenied" }]);
  });
});
