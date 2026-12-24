import type { WritePage } from "@ownmcp/contracts/attempt";
import { clients } from "@ownmcp/actions/clients";
import type { DeviceAttempt } from "@ownmcp/contracts/device-activity";
import type { CatalogError } from "@ownmcp/contracts/errors";
import type { AccountList } from "@ownmcp/contracts/grant";
import type { ActivityChange, ActivityPage, LimitRow } from "@ownmcp/contracts/settings";
import { DateTime, Effect, Result, Schema } from "effect";
import { engine } from "$lib/shell.ts";
import { listKnownAccounts, readSite, Site } from "./access/contract.ts";
import { activityCopy, changeTold, deviceTold, type Names, writeTold } from "./activity-copy.ts";
import { Setting, settingOf } from "./activity-restore.ts";
import { failureText, missingAccount, places } from "./catalog.ts";
import { readLimits } from "./limits.ts";

const Kind = Schema.Literals(["site", "limit", "times", "restore", "pause", "resume", "account", "assistant", "device"]);

export type Kind = typeof Kind.Type;

export const Row = Schema.Struct({
  id: Schema.String,
  at: Schema.Number,
  caller: Schema.String,
  kind: Kind,
  site: Schema.NullOr(Schema.String),
  account: Schema.NullOr(Schema.String),
  action: Schema.String,
  sentence: Schema.String,
  word: Schema.NullOr(Schema.String),
  result: Schema.NullOr(Schema.String),
  ended: Schema.NullOr(Schema.Number),
  setting: Schema.NullOr(Setting),
});

export type Row = typeof Row.Type;

export const Loaded = Schema.Struct({ entries: Schema.Array(Row), cursor: Schema.NullOr(Schema.String) });

export type Loaded = typeof Loaded.Type;

export const Depth = Schema.Struct({ count: Schema.Number, last: Schema.String });

export type Depth = typeof Depth.Type;

export const Known = Schema.Struct({
  sources: Schema.Record(Schema.String, Loaded),
  accounts: Schema.Record(Schema.String, Schema.Struct({ label: Schema.String, integration: Schema.String, connected: Schema.Boolean })),
  sites: Schema.Record(Schema.String, Site),
  callers: Schema.Record(Schema.String, Schema.String),
  unread: Schema.Array(Schema.String),
  locked: Schema.Boolean,
  stuck: Schema.Boolean,
  since: Schema.NullOr(Schema.Number),
});

export type Known = typeof Known.Type;

export type Reach = { readonly depths: Readonly<Record<string, Depth>>; readonly further: string | null; readonly only: string | null };

const firstPage = 20;

const longestPage = 100;

type Page<E> = { readonly entries: ReadonlyArray<E>; readonly cursor: string | null };

type Held<E> = Page<E> & { readonly stuck: boolean };

const reading =
  <E extends { readonly id: string }>(ask: (limit: number, cursor: string | undefined) => Effect.Effect<Page<E>, CatalogError>) =>
  (depth: Depth | undefined, further: boolean): Effect.Effect<Held<E>, CatalogError> =>
    Effect.gen(function* () {
      const entries: Array<E> = [];
      let cursor: string | undefined;
      const reached = () => depth === undefined || (entries.length >= depth.count && (entries.length >= depth.count + longestPage || entries.some(({ id }) => id === depth.last)));
      const next = (limit: number) =>
        Effect.map(ask(limit, cursor), (page) => {
          entries.push(...page.entries);
          cursor = page.cursor ?? undefined;
        });
      yield* next(depth === undefined ? firstPage : Math.min(depth.count, longestPage));
      while (cursor !== undefined && !reached()) yield* next(Math.min(Math.max((depth?.count ?? 0) - entries.length, firstPage), longestPage));
      const stuck = further && cursor !== undefined && Result.isFailure(yield* Effect.result(next(firstPage)));
      return { entries, cursor: cursor ?? null, stuck };
    });

const anew = <E>(read: (depth: Depth | undefined, further: boolean) => Effect.Effect<Held<E>, CatalogError>, depth: Depth | undefined, further: boolean) =>
  Effect.catchTag(read(depth, further), "CursorExpired", () => read(undefined, false));

const asked = <A>(ask: (client: Effect.Success<typeof engine>) => Effect.Effect<A, CatalogError>) => Effect.scoped(Effect.flatMap(engine, ask));

const timeOf = (at: DateTime.Utc) => DateTime.toEpochMillis(at);

export const you = "you";

const profileKey = (profile: string) => `profile ${profile}`;

type Listed = WritePage["writes"][number];

const writeRow = (write: Listed, names: Names): Row => ({
  id: write.attemptId,
  at: timeOf(write.at),
  caller: write.by.entry === "stdio" ? profileKey(write.by.profile) : you,
  kind: "site",
  site: write.integration,
  account: write.account,
  action: write.tool ?? "",
  ...writeTold(write, names),
  ended: write.settledAt === null ? null : timeOf(write.settledAt),
  setting: null,
});

const changeRow = (change: ActivityChange, names: Names): Row => ({
  id: change.change,
  at: timeOf(change.at),
  caller: change.by.kind === "assistant" ? profileKey(change.by.profile) : you,
  kind: change.action === "restore" ? "restore" : change.setting === "limit" ? "limit" : "times",
  site: null,
  account: change.account,
  action: change.setting === "limit" ? "limit set" : change.action === "off" ? "schedule off" : "schedule set",
  ...changeTold(change, names),
  ended: null,
  setting: settingOf(change, names),
});

const deviceKinds: { readonly [A in DeviceAttempt["action"]]: Kind } = {
  "settings set": "device",
  "client group": "device",
  "client grant": "assistant",
  "client connect": "assistant",
  "client undo": "assistant",
  "account pause": "pause",
  "account resume": "resume",
  "account disconnect": "account",
  "account connect": "account",
  "account delete-data": "account",
  "storage reclaim": "device",
};

const accountIn = (attempt: DeviceAttempt) => {
  switch (attempt.action) {
    case "account pause":
    case "account resume":
    case "account disconnect":
    case "account delete-data":
      return attempt.target;
    case "account connect":
      return "account" in attempt.target ? attempt.target.account : null;
    default:
      return null;
  }
};

const deviceRow = (attempt: DeviceAttempt, names: Names): Row => ({
  id: attempt.id,
  at: timeOf(attempt.at),
  caller: attempt.by.kind === "assistant" ? profileKey(attempt.by.profile) : you,
  kind: deviceKinds[attempt.action],
  site: null,
  account: accountIn(attempt),
  action: attempt.action,
  ...deviceTold(attempt, names),
  ended: null,
  setting: null,
});

const connected: ReadonlySet<AccountList["accounts"][number]["state"]> = new Set(["active", "paused", "signedOut", "checkpoint"] as const);

export const settingsOf = (account: string) => `settings ${account}`;

const listWrites = (journal: { since: number | null }, only: string | null) =>
  reading((limit, cursor) =>
    Effect.map(asked((client) => client["activity writes"]({ limit, ...(only === null ? {} : { account: only }), ...(cursor === undefined ? {} : { cursor }) })), ({ writes, cursor: next, journalSince }) => {
      journal.since = journalSince === undefined ? null : timeOf(journalSince);
      return { entries: writes.map((write) => ({ ...write, id: write.attemptId })), cursor: next };
    }),
  );

const listChanges = (account: string) =>
  reading((limit, cursor) =>
    Effect.map(asked((client) => client["activity list"]({ account, limit, ...(cursor === undefined ? {} : { cursor }) })), ({ changes, cursor: next }: ActivityPage) => ({ entries: changes.map((change) => ({ ...change, id: change.change })), cursor: next })),
  );

const listDevice = Effect.map(asked((client) => client["activity device"]({})), ({ attempts }) => attempts);

const listProfiles = Effect.map(asked((client) => client["client list"]({})), ({ profiles }) => profiles);

const orNone = <A>(effect: Effect.Effect<ReadonlyArray<A>, CatalogError>) => Effect.orElseSucceed(effect, (): ReadonlyArray<A> => []);

const limitWords = (accounts: ReadonlyArray<string>) =>
  Effect.map(
    Effect.forEach(accounts, (account) => Effect.map(orNone(readLimits(account)), (limits) => [account, limits] as const)),
    (read): Names["limit"] => {
      const held = new Map<string, ReadonlyArray<LimitRow>>(read);
      return ({ account, key, name }) => held.get(account)?.find((limit) => limit.key === key && limit.name === name) ?? null;
    },
  );

const sitesOf = (integrations: ReadonlyArray<string>) =>
  Effect.map(Effect.forEach(integrations, (integration) => Effect.map(readSite(integration), (site) => (site === null ? [] : [[integration, site] as const]))), (sites): Known["sites"] => Object.fromEntries(sites.flat()));

const keyringLocked = (error: CatalogError) => error._tag === "StoreLocked" && error.keyringLocked === true;

const shownFailure = (error: CatalogError, failed: string) => failureText(error, { ...places.account, failed });

const nothing: Held<Listed & { readonly id: string }> = { entries: [], cursor: null, stuck: false };

export const readActivity = ({ depths, further, only }: Reach): Effect.Effect<Known> =>
  Effect.gen(function* () {
    const journal: { since: number | null } = { since: null };
    const [writes, device, accounts, profiles] = [
      yield* Effect.result(Effect.catchIf(anew(listWrites(journal, only), depths["writes"], further === "writes"), (error) => only !== null && missingAccount(error), () => Effect.succeed(nothing))),
      yield* Effect.result(Effect.map(listDevice, (attempts) => attempts.filter((attempt) => only === null || accountIn(attempt) === only))),
      yield* Effect.result(listKnownAccounts),
      yield* orNone(listProfiles),
    ];
    const known: AccountList["accounts"] = Result.getOrElse(accounts, () => []);
    const settings = yield* Effect.forEach(known.filter(({ selector }) => only === null || selector === only), ({ selector }) => Effect.map(Effect.result(anew(listChanges(selector), depths[settingsOf(selector)], further === settingsOf(selector))), (read) => ({ account: selector, read })));
    const written = Result.isSuccess(writes) ? writes.success.entries : [];
    const sites = yield* sitesOf([...new Set([...known.map(({ integration }) => integration), ...written.flatMap(({ integration }) => (integration === null ? [] : [integration]))])]);
    const limited = settings.flatMap(({ account, read }) => (Result.isSuccess(read) && read.success.entries.some(({ setting }) => setting === "limit") ? [account] : []));
    const siteOf = (integration: string | null) => (integration === null ? null : (sites[integration]?.label ?? null));
    const callers = Object.fromEntries(profiles.map(({ id, label }) => [profileKey(id), label ?? id]));
    const names: Names = {
      site: siteOf,
      siteOf: (account) => siteOf(known.find(({ selector }) => selector === account)?.integration ?? written.find((write) => write.account === account)?.integration ?? null),
      assistant: (profile) => callers[profileKey(profile)] ?? activityCopy.goneAssistant,
      program: (client) => clients.find(({ id }) => id === client)?.name ?? client,
      limit: yield* limitWords(limited),
    };
    const sources: Record<string, Loaded> = {};
    if (Result.isSuccess(writes)) sources["writes"] = { entries: writes.success.entries.map((write) => writeRow(write, names)), cursor: writes.success.cursor };
    if (Result.isSuccess(device)) sources["device"] = { entries: device.success.map((attempt) => deviceRow(attempt, names)), cursor: null };
    for (const { account, read } of settings) if (Result.isSuccess(read)) sources[settingsOf(account)] = { entries: read.success.entries.map((change) => changeRow(change, names)), cursor: read.success.cursor };
    const unreadSettings = Result.isFailure(accounts) ? accounts.failure : settings.flatMap(({ read }) => (Result.isFailure(read) ? [read.failure] : []))[0];
    const failures = [
      ...(Result.isFailure(writes) ? [{ error: writes.failure, failed: activityCopy.unread.writes }] : []),
      ...(unreadSettings === undefined ? [] : [{ error: unreadSettings, failed: activityCopy.unread.settings }]),
      ...(Result.isFailure(device) ? [{ error: device.failure, failed: activityCopy.unread.device }] : []),
    ];
    return {
      sources,
      accounts: Object.fromEntries(known.map(({ selector, label, integration, state }) => [selector, { label, integration, connected: connected.has(state) }])),
      sites,
      callers,
      unread: failures.filter(({ error }) => !keyringLocked(error)).map(({ error, failed }) => shownFailure(error, failed)),
      locked: failures.some(({ error }) => keyringLocked(error)),
      stuck: (Result.isSuccess(writes) && writes.success.stuck) || settings.some(({ read }) => Result.isSuccess(read) && read.success.stuck),
      since: journal.since,
    };
  });

export const openStores = Effect.ignore(asked((client) => client["storage show"]({})));
