import { afterEach, describe, expect, test } from "bun:test";
import { copyFileSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Grant } from "@ownmcp.dev/contracts/grant";
import type { LimitTarget } from "@ownmcp.dev/core/limit-store";
import { Clock, DateTime, Deferred, Effect, Layer, Option, Result, Stream } from "effect";
import { AccountSource, type Enrolled, layerNoRecipes } from "../src/accounts.ts";
import { stores } from "../src/daemon.ts";
import { journalFile, settingsFile } from "../src/platform.ts";
import type { Executor } from "@ownmcp.dev/core/executor";
import { makeJournal } from "@ownmcp.dev/core/journal";
import { sealed } from "../../../packages/core/test/journal-store.ts";
import { layerSettings, makeSettings, SettingsStores } from "../src/settings.ts";
import { siteRecipeWith } from "./edited-recipe.ts";
import { servicesAt } from "./mirror-start.ts";
import { actionOver, callAction, grantOver, enrolled, enrolmentOf, errorClassOf, fixtureRecipe, fixtureRecipes, fixtureSite, integration, mcpAt, platformAt, runDaemon, scriptedLease, seedAccounts, shifted, sourceWith, testEndpoint, withJournal, withSettings } from "./platform-engine.ts";

const directories: Array<string> = [];

const stops: Array<() => Promise<unknown>> = [];

afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

const made = () => {
  const directory = mkdtempSync(path.join(process.platform === "win32" ? tmpdir() : "/tmp", "ownmcp-settings-"));
  directories.push(directory);
  return directory;
};

const installed = async () => {
  const root = made();
  await seedAccounts(root);
  writeFileSync(path.join(root, "profiles.json"), JSON.stringify({ profiles: [{ id: "default", desktopControl: true }] }));
  return root;
};

const engineAt = async (root: string, site: ReturnType<typeof fixtureSite>, clock?: Clock.Clock, options: Parameters<typeof platformAt>[1] = {}, executor: Executor = site.executor, recipes = fixtureRecipes) => {
  const target = testEndpoint(made());
  const { lease } = scriptedLease(() => Effect.succeed(executor));
  const daemon = runDaemon(platformAt(root, options).place, target, undefined, enrolmentOf(sourceWith([enrolled("a")]), lease, recipes), clock);
  await daemon.announced;
  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    await daemon.stop();
  };
  stops.push(stop);
  return { target, stop };
};

const isRecord = (value: unknown): value is { readonly [key: string]: unknown } => typeof value === "object" && value !== null;

const fieldOf = (value: unknown, ...keys: ReadonlyArray<string>): unknown => keys.reduce<unknown>((held, key) => (isRecord(held) ? held[key] : undefined), value);

type Answer = Result.Result<unknown, unknown>;

const refusal = (answer: Answer) => (Result.isSuccess(answer) ? "passed" : fieldOf(answer.failure, "_tag"));

const whoami = (target: Parameters<typeof actionOver>[0]) => actionOver(target, "tool call", { tool: "whoami", account: "a", input: {} });

const shown = (root: string, target: LimitTarget) => withSettings(root, (stores) => stores.limits.show(target));

const readClass: LimitTarget = { account: "a", key: "class", name: "read" };

const limitTo = async (engine: { readonly target: Parameters<typeof actionOver>[0] }, root: string, target: LimitTarget, limit: number) => {
  const { revision } = await shown(root, target);
  return actionOver(engine.target, "limit set", { account: target.account, key: target.key, ...(target.name === null ? {} : { name: target.name }), limit, expectedRevision: revision });
};

const resetOf = (answer: Answer) => (Result.isFailure(answer) ? fieldOf(answer.failure, "until") : undefined);

const isoOf = (value: unknown) => (DateTime.isDateTime(value) ? DateTime.formatIso(value) : value);

describe("the settings each admission reads", () => {
  test("a class limit set to 2 refuses the third read with its reset, also after a restart", async () => {
    const root = await installed();
    const site = fixtureSite();
    const engine = await engineAt(root, site);
    await limitTo(engine, root, readClass, 2);
    const passed = [await whoami(engine.target), await whoami(engine.target)].map(refusal);
    const third = await whoami(engine.target);
    await engine.stop();
    const again = await engineAt(root, site);
    const fourth = await whoami(again.target);
    expect({ passed, third: refusal(third), reset: DateTime.isDateTime(resetOf(third)), fourth: refusal(fourth), requests: site.requests().length }).toEqual({
      passed: ["passed", "passed"],
      third: "RateLimited",
      reset: true,
      fourth: "RateLimited",
      requests: 2,
    });
  });

  test("a half share of a class limit of 8 refuses the fifth read until the reset of the share's window, also after a restart", async () => {
    const root = await installed();
    const site = fixtureSite();
    const time = shifted();
    time.at("2027-03-10T10:00:00.000Z");
    const engine = await engineAt(root, site, time.clock);
    await withJournal(root, "retained", (journal) => journal.setShare("a", "class", "read", 1, 2));
    await limitTo(engine, root, readClass, 8);
    const passed: Array<unknown> = [];
    for (let call = 0; call < 4; call += 1) passed.push(refusal(await whoami(engine.target)));
    const fifth = await whoami(engine.target);
    await engine.stop();
    const again = await engineAt(root, site, time.clock);
    const sixth = await whoami(again.target);
    expect({ passed, fifth: [refusal(fifth), isoOf(resetOf(fifth))], sixth: [refusal(sixth), isoOf(resetOf(sixth))], requests: site.requests().length }).toEqual({
      passed: ["passed", "passed", "passed", "passed"],
      fifth: ["RateLimited", "2027-03-11T00:00:00.000Z"],
      sixth: ["RateLimited", "2027-03-11T00:00:00.000Z"],
      requests: 4,
    });
  });

  test("a schedule of two alternate-week rules with a closed date refuses outside with the next opening across the closed week, the closed date, a DST change and a restart, and passes at that opening", async () => {
    const root = await installed();
    const site = fixtureSite();
    const time = shifted();
    time.at("2027-03-22T08:30:00.000Z");
    const engine = await engineAt(root, site, time.clock);
    const before = refusal(await whoami(engine.target));
    const rule = (weekday: string, start: string, end: string) => ({ rule: { weekdays: [weekday], start, end, zone: "Europe/Berlin", interval: 2, anchor: "2027-03-22" } });
    const { revision } = await withSettings(root, (stores) => stores.schedule.show("a"));
    await actionOver(engine.target, "schedule set", { account: "a", rules: [rule("monday", "09:00", "10:00"), rule("wednesday", "14:00", "15:00")], on: true, closedDates: ["2027-04-05"], expectedRevision: revision });
    const outcomes: Array<readonly [string, unknown, unknown]> = [];
    const probe = async (target: Parameters<typeof actionOver>[0], iso: string) => {
      time.at(iso);
      const sent = site.requests().length;
      const answer = await whoami(target);
      const opens = Result.isFailure(answer) ? fieldOf(answer.failure, "opensAt", "until") : undefined;
      outcomes.push([iso, refusal(answer) === "OutsideSchedule" ? DateTime.formatIso(DateTime.makeUnsafe(opens as DateTime.Utc)) : refusal(answer), site.requests().length - sent]);
    };
    await probe(engine.target, "2027-03-22T08:30:00.000Z");
    await probe(engine.target, "2027-03-22T10:00:00.000Z");
    await probe(engine.target, "2027-03-24T13:00:00.000Z");
    await probe(engine.target, "2027-03-24T14:30:00.000Z");
    await engine.stop();
    time.at("2027-04-07T11:59:59.000Z");
    const again = await engineAt(root, site, time.clock);
    await probe(again.target, "2027-04-07T11:59:59.000Z");
    await probe(again.target, "2027-04-07T12:00:00.000Z");
    expect({ before, outcomes }).toEqual({
      before: "passed",
      outcomes: [
        ["2027-03-22T08:30:00.000Z", "passed", 1],
        ["2027-03-22T10:00:00.000Z", "2027-03-24T13:00:00.000Z", 0],
        ["2027-03-24T13:00:00.000Z", "passed", 1],
        ["2027-03-24T14:30:00.000Z", "2027-04-07T12:00:00.000Z", 0],
        ["2027-04-07T11:59:59.000Z", "2027-04-07T12:00:00.000Z", 0],
        ["2027-04-07T12:00:00.000Z", "passed", 1],
      ],
    });
  });
});

const grantFor = (defaultLevel: "readWrite" | "none"): Grant => ({ principal: { entry: "stdio", profile: "default" }, selection: { kind: "allAccounts", defaultLevel }, newTools: "level", known: [], entries: [] });

const rowsOf = (answer: Answer) => {
  const limits = Result.isSuccess(answer) ? fieldOf(answer.success, "limits") : undefined;
  return Array.isArray(limits) ? limits.map((row: unknown) => ({ ...(isRecord(row) ? row : {}), resetAt: isoOf(fieldOf(row, "resetAt")) })) : answer;
};

describe("the limits limit show names", () => {
  const wordsWith = async (edits: Parameters<typeof siteRecipeWith>[0]) => {
    const engine = await engineAt(await installed(), fixtureSite(), undefined, {}, undefined, new Map([[integration, siteRecipeWith(edits)]]));
    const rows = rowsOf(await actionOver(engine.target, "limit show", { account: "a" }));
    return Array.isArray(rows) ? rows.map((row: unknown) => ["key", "name", "label", "window"].map((field) => fieldOf(row, field))) : rows;
  };

  test("a class and a route with a label show it beside their name, and each row shows its window", async () => {
    expect(await wordsWith({ "limits.classes.message.label": "Messages", "limits.routes.api.label": "Requests" })).toEqual([
      ["class", "read", "read", "utcDay"],
      ["class", "message", "Messages", "utcWeek"],
      ["route", "api", "Requests", "minute"],
      ["route", "send", "send", "minute"],
      ["day", null, null, "day"],
    ]);
  });

  test("a recipe without labels shows the name of each class and route as its label", async () => {
    expect(await wordsWith({})).toEqual([
      ["class", "read", "read", "utcDay"],
      ["class", "message", "message", "utcWeek"],
      ["route", "api", "api", "minute"],
      ["route", "send", "send", "minute"],
      ["day", null, null, "day"],
    ]);
  });

  test("a half share of a class limit set to 8 shows per key the configured limit with its revision, the maximum, the effective 4, the spent count and the scope install, also after a restart", async () => {
    const root = await installed();
    const site = fixtureSite();
    const time = shifted();
    time.at("2027-03-10T10:00:00.000Z");
    const engine = await engineAt(root, site, time.clock);
    await withJournal(root, "retained", (journal) => journal.setShare("a", "class", "read", 1, 2));
    await limitTo(engine, root, readClass, 8);
    await whoami(engine.target);
    await whoami(engine.target);
    const before = rowsOf(await actionOver(engine.target, "limit show", { account: "a" }));
    await engine.stop();
    const again = await engineAt(root, site, time.clock);
    const after = rowsOf(await actionOver(again.target, "limit show", { account: "a" }));
    const { revision } = await shown(root, readClass);
    const keyed = (rows: unknown) => (Array.isArray(rows) ? rows.map((row: unknown) => [fieldOf(row, "key"), fieldOf(row, "name"), fieldOf(row, "effective"), fieldOf(row, "spent"), fieldOf(row, "scope")]) : rows);
    const seen: unknown = { read: Array.isArray(before) ? before[0] : before, keys: keyed(before), same: after };
    expect(seen).toEqual({
      read: { key: "class", name: "read", label: "read", window: "utcDay", configured: { limit: 8, revision }, maximum: 1000, effective: 4, shared: true, spent: 2, remaining: 2, scope: "install", resetAt: "2027-03-11T00:00:00.000Z" },
      keys: [
        ["class", "read", 4, 2, "install"],
        ["class", "message", 20, 0, "install"],
        ["route", "api", 30, 2, "install"],
        ["route", "send", 30, 0, "install"],
        ["day", null, 2000, 2, "install"],
      ],
      same: before,
    });
  });

  test.each(["class", "route"] as const)("limit set refuses a %s named like a member of every object as it refuses an unknown name, and the limits stay as they were", async (key) => {
    const root = await installed();
    const time = shifted();
    time.at("2027-03-10T10:00:00.000Z");
    const engine = await engineAt(root, fixtureSite(), time.clock);
    const limits = async () => rowsOf(await actionOver(engine.target, "limit show", { account: "a" }));
    const before = await limits();
    const unknown = await limitTo(engine, root, { account: "a", key, name: "unknown" }, 5);
    const answers = [];
    for (const name of ["constructor", "toString", "__proto__"]) answers.push(await limitTo(engine, root, { account: "a", key, name }, 5));
    expect({ unknown: refusal(unknown), answers, limits: await limits() }).toEqual({ unknown: "InputInvalid", answers: [unknown, unknown, unknown], limits: before });
  });
});

const stepping = (first: string, then: string): Clock.Clock => {
  const real = Clock.Clock.defaultValue();
  let reads = 0;
  const millis = () => {
    reads += 1;
    return Date.parse(reads === 1 ? first : then);
  };
  return {
    currentTimeMillisUnsafe: millis,
    currentTimeMillis: Effect.sync(millis),
    currentTimeNanosUnsafe: () => BigInt(millis()) * 1_000_000n,
    currentTimeNanos: Effect.sync(() => BigInt(millis()) * 1_000_000n),
    monotonicTimeNanosUnsafe: () => real.monotonicTimeNanosUnsafe(),
    monotonicTimeNanos: Effect.sync(() => real.monotonicTimeNanosUnsafe()),
    sleep: (duration) => real.sleep(duration),
  };
};

describe("the settings of an account whose recipe is gone", () => {
  const outcomes = async (known: AccountSource["Service"]["known"]) => {
    const source = Layer.succeed(AccountSource)({ device: "", known, current: Effect.succeed([]), changes: Stream.make([]) });
    const services = layerSettings.pipe(Layer.provide(Layer.mergeAll(platformAt(await installed()).platform, source, layerNoRecipes)));
    const failed = Effect.flatMap(SettingsStores, (settings) => Effect.all([Effect.flip(settings.limits("a")), Effect.flip(settings.use("a", () => Effect.void))]));
    return (await Effect.runPromise(Effect.scoped(Effect.provide(failed, services)))).map(({ _tag }) => _tag);
  };

  test("the limits and a change each fail as RecipeRemoved", async () => {
    expect(await outcomes(Effect.succeed([{ account: "a", integration: "lost-site", number: 1, placement: "device", state: "active" }]))).toEqual(["RecipeRemoved", "RecipeRemoved"]);
  });

  test("a list of accounts that cannot be read is no removed recipe", async () => {
    expect(await outcomes(Effect.fail({ _tag: "StoreRefused" }))).toEqual(["StoreRefused", "StoreRefused"]);
  });
});

describe("the window limit show reads", () => {
  test("a limit show that starts one millisecond before midnight takes the spent count and the reset of the read class from the same day", async () => {
    const root = await installed();
    const site = fixtureSite();
    const time = shifted();
    time.at("2027-03-10T23:59:59.000Z");
    const engine = await engineAt(root, site, time.clock);
    await whoami(engine.target);
    await engine.stop();
    const rows = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const journal = makeJournal(yield* stores.journal(journalFile(root), "retained"), { sealed });
          const sql = yield* stores.settings(settingsFile(root), "retained");
          const settings = yield* makeSettings({ use: (work) => work(sql) }, () => Effect.succeed(Option.some(fixtureRecipe.document.limits)), "Etc/UTC", (account, budget, names, at) => journal.balances(account, budget, names, at));
          return yield* Effect.provideService(settings.limits("a"), Clock.Clock, stepping("2027-03-10T23:59:59.999Z", "2027-03-11T00:00:00.000Z"));
        }),
      ).pipe(Effect.provide(servicesAt(root)), Effect.orDie),
    );
    const read = rows.find((row) => row.key === "class" && row.name === "read");
    expect({ spent: read?.spent, resetAt: isoOf(read?.resetAt) }).toEqual({ spent: 1, resetAt: "2027-03-11T00:00:00.000Z" });
  });

  test("an exhausted route names the reset the next call is refused until", async () => {
    const root = await installed();
    const site = fixtureSite();
    const time = shifted();
    time.at("2027-03-10T10:00:00.000Z");
    const engine = await engineAt(root, site, time.clock);
    await limitTo(engine, root, { account: "a", key: "route", name: "api" }, 1);
    await whoami(engine.target);
    const rows = rowsOf(await actionOver(engine.target, "limit show", { account: "a" }));
    const next = await whoami(engine.target);
    const api = Array.isArray(rows) ? rows.find((row) => fieldOf(row, "key") === "route" && fieldOf(row, "name") === "api") : rows;
    expect({ spent: fieldOf(api, "spent"), remaining: fieldOf(api, "remaining"), resetAt: fieldOf(api, "resetAt"), next: [refusal(next), isoOf(resetOf(next))] }).toEqual({
      spent: 1,
      remaining: 0,
      resetAt: isoOf(resetOf(next)),
      next: ["RateLimited", isoOf(resetOf(next))],
    });
  });
});

const frozen = (iso: string): Clock.Clock => {
  const real = Clock.Clock.defaultValue();
  const millis = () => Date.parse(iso);
  return {
    currentTimeMillisUnsafe: millis,
    currentTimeMillis: Effect.sync(millis),
    currentTimeNanosUnsafe: () => BigInt(millis()) * 1_000_000n,
    currentTimeNanos: Effect.sync(() => BigInt(millis()) * 1_000_000n),
    monotonicTimeNanosUnsafe: () => real.monotonicTimeNanosUnsafe(),
    monotonicTimeNanos: Effect.sync(() => real.monotonicTimeNanosUnsafe()),
    sleep: (duration) => real.sleep(duration),
  };
};

describe("the route reset limit show names during a call", () => {
  test("while a read holds the only slot of route api, limit show names the reset that refuses the next read", async () => {
    const root = await installed();
    const site = fixtureSite();
    const hold = { armed: false, reached: Deferred.makeUnsafe<void>(), release: Deferred.makeUnsafe<void>() };
    const executor: Executor = {
      ...site.executor,
      read: (request) =>
        Effect.suspend(() => {
          if (!hold.armed) return site.executor.read(request);
          hold.armed = false;
          return Effect.andThen(Deferred.succeed(hold.reached, undefined), Effect.andThen(Deferred.await(hold.release), site.executor.read(request)));
        }),
    };
    const engine = await engineAt(root, site, frozen("2027-03-10T10:00:00.000Z"), {}, executor);
    await limitTo(engine, root, { account: "a", key: "route", name: "api" }, 1);
    hold.armed = true;
    const first = whoami(engine.target);
    await Effect.runPromise(Deferred.await(hold.reached));
    const rows = rowsOf(await actionOver(engine.target, "limit show", { account: "a" }));
    const next = await whoami(engine.target);
    await Effect.runPromise(Deferred.succeed(hold.release, undefined));
    const done = await first;
    const api = Array.isArray(rows) ? rows.find((row) => fieldOf(row, "key") === "route" && fieldOf(row, "name") === "api") : rows;
    expect({ inFlight: { spent: fieldOf(api, "spent"), remaining: fieldOf(api, "remaining"), resetAt: fieldOf(api, "resetAt") }, refused: [refusal(next), isoOf(resetOf(next))], first: refusal(done) }).toEqual({
      inFlight: { spent: 1, remaining: 0, resetAt: "2027-03-10T10:01:00.000Z" },
      refused: ["RateLimited", "2027-03-10T10:01:00.000Z"],
      first: "passed",
    });
  });
});

describe("restoring a configured limit", () => {
  test("a limit set from 6 to 10 is restored to 6 after a restart and a day edit, and a client whose grant was revoked keeps the setting and its receipts", async () => {
    const root = await installed();
    const site = fixtureSite();
    const engine = await engineAt(root, site);
    await limitTo(engine, root, readClass, 6);
    const raised = await limitTo(engine, root, readClass, 10);
    const reverses = fieldOf(Result.isSuccess(raised) ? raised.success : undefined, "receipt", "change");
    await engine.stop();
    const again = await engineAt(root, site);
    await limitTo(again, root, { account: "a", key: "day", name: null }, 1500);
    const restored = await actionOver(again.target, "limit set", { account: "a", key: "class", name: "read", reverses, expectedRevision: (await shown(root, readClass)).revision });
    await grantOver(again.target, grantFor("readWrite"), ["a"]);
    await grantOver(again.target, grantFor("none"), ["a"]);
    const before = { limit: (await shown(root, readClass)).limit, receipts: (await withSettings(root, (stores) => stores.limits.receipts("a"))).length };
    const client = await mcpAt(again.target, "default");
    const denied = await client.called("ownmcp_limit_set", { account: "a", key: "class", name: "read", limit: 9, expectedRevision: (await shown(root, readClass)).revision });
    client.close();
    const after = { limit: (await shown(root, readClass)).limit, receipts: (await withSettings(root, (stores) => stores.limits.receipts("a"))).length };
    expect({
      restored: [fieldOf(Result.isSuccess(restored) ? restored.success : undefined, "limit"), fieldOf(Result.isSuccess(restored) ? restored.success : undefined, "receipt", "reverses") === reverses],
      day: (await shown(root, { account: "a", key: "day", name: null })).limit,
      denied: errorClassOf(denied),
      kept: after,
      before,
    }).toEqual({ restored: [6, true], day: 1500, denied: "GrantDenied", kept: before, before: { limit: 6, receipts: 4 } });
  });
});

const replaced = (file: string) => {
  copyFileSync(file, `${file}.copy`);
  renameSync(`${file}.copy`, file);
};

describe("an unavailable settings store", () => {
  test("a locked settings store refuses every platform admission with StoreLocked and the engine keeps answering status show and client list", async () => {
    const root = await installed();
    const site = fixtureSite();
    const engine = await engineAt(root, site, undefined, { unavailable: (ref) => ref.purpose === "journal" && ref.account === "settings" });
    const read = await whoami(engine.target);
    const write = await actionOver(engine.target, "tool call", { tool: "send_message", account: "a", input: { conversation: "c-1", text: "hi" }, intentId: "k1" });
    const status = await actionOver(engine.target, "status show", {});
    const clients = await actionOver(engine.target, "client list", {});
    expect({ read: refusal(read), write: refusal(write), requests: site.requests(), status: Result.isSuccess(status), clients: Result.isSuccess(clients) }).toEqual({
      read: "StoreLocked",
      write: "StoreLocked",
      requests: [],
      status: true,
      clients: true,
    });
  });

  test.skipIf(process.platform === "win32")("a settings store replaced on disk after the start refuses the next platform admission with StoreLocked", async () => {
    const root = await installed();
    const site = fixtureSite();
    const engine = await engineAt(root, site);
    const first = refusal(await whoami(engine.target));
    replaced(settingsFile(root));
    const next = refusal(await whoami(engine.target));
    const status = await actionOver(engine.target, "status show", {});
    expect({ first, next, requests: site.requests().length, status: Result.isSuccess(status) }).toEqual({ first: "passed", next: "StoreLocked", requests: 1, status: true });
  });
});
