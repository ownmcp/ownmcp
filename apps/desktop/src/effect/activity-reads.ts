import type { WritePage } from "@ownmcp.dev/contracts/attempt";
import { type DeviceAttempt, isListedAttempt, type ListedAttempt } from "@ownmcp.dev/contracts/device-activity";
import type { CatalogError } from "@ownmcp.dev/contracts/errors";
import type { AccountList, NamedRegistration, Registration } from "@ownmcp.dev/contracts/grant";
import type { ActivityChange, ActivityPage, LimitRow } from "@ownmcp.dev/contracts/settings";
import { DateTime, Effect, Result, Schema } from "effect";
import { engine } from "$lib/shell.ts";
import { listKnownAccounts, Site } from "./access/contract.ts";
import { removable } from "./account-state.ts";
import { activityCopy, changeTold, deviceTold, type Names, quoted, writeTold } from "./activity-copy.ts";
import { Setting, settingOf } from "./activity-restore.ts";
import { nameOf } from "./assistant-programs.ts";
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
  named: Schema.NullOr(Schema.String),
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
  callers: Schema.Record(Schema.String, Schema.Struct({ id: Schema.String, name: Schema.String, named: Schema.NullOr(Schema.String) })),
  unread: Schema.Array(Schema.Struct({ text: Schema.String, closed: Schema.Boolean })),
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

type Caller = { readonly key: string; readonly shown: null | "unnamed" | { readonly profile: string } | { readonly clientId: string } };

const you: Caller = { key: "you", shown: null };

const unknown: Caller = { key: "unknown", shown: "unnamed" };

const assistantOf = (profile: string): Caller => ({ key: `profile ${profile}`, shown: { profile } });

const registrationOf = ({ issuer, clientId }: Registration): Caller => ({ key: `registration ${issuer} ${clientId}`, shown: { clientId } });

type Listed = WritePage["writes"][number];

const writerOf = ({ by }: Pick<Listed, "by">): Caller => {
  switch (by.entry) {
    case "owner":
    case "desktop":
      return you;
    case "stdio":
      return assistantOf(by.profile);
    case "tailscale":
      return registrationOf(by);
    case "unknown":
      return unknown;
  }
};

const makerOf = ({ by }: Pick<ActivityChange, "by"> | Pick<DeviceAttempt, "by">): Caller => {
  switch (by.kind) {
    case "owner":
      return you;
    case "assistant":
      return assistantOf(by.profile);
    case "registration":
      return registrationOf(by);
    case "otherAssistant":
      return unknown;
  }
};

const writeRow = (write: Listed, names: Names): Row => ({
  id: write.attemptId,
  at: timeOf(write.at),
  caller: writerOf(write).key,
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
  caller: makerOf(change).key,
  kind: change.action === "restore" ? "restore" : change.setting === "limit" ? "limit" : "times",
  site: null,
  account: change.account,
  action: change.setting === "limit" ? "limit set" : change.action === "off" ? "schedule off" : "schedule set",
  ...changeTold(change, names),
  ended: null,
  setting: settingOf(change, names),
});

const deviceKinds: { readonly [A in ListedAttempt["action"]]: Kind } = {
  "settings set": "device",
  "client group": "device",
  "client recording": "device",
  "client grant": "assistant",
  "client remove": "assistant",
  "client connect": "assistant",
  "client undo": "assistant",
  "account pause": "pause",
  "account resume": "resume",
  "account disconnect": "account",
  "account label": "account",
  "account connect": "account",
  "account delete-data": "account",
  "account delete": "account",
  "capture delete": "device",
  "storage reclaim": "device",
  "storage renew": "device",
  "tailscale route": "device",
  "first sign-in": "assistant",
};

const accountIn = (attempt: ListedAttempt) => {
  switch (attempt.action) {
    case "account pause":
    case "account resume":
    case "account disconnect":
    case "account label":
    case "account delete-data":
    case "account delete":
    case "capture delete":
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
  caller: makerOf(attempt).key,
  kind: isListedAttempt(attempt) ? deviceKinds[attempt.action] : "device",
  site: null,
  account: isListedAttempt(attempt) ? accountIn(attempt) : null,
  action: attempt.action,
  ...deviceTold(attempt, names),
  ended: null,
  setting: null,
});

export const settingsOf = (account: string) => `settings ${account}`;

type Journal = { since: number | null; registrations: ReadonlyArray<NamedRegistration> };

const listWrites = (journal: Journal, only: string | null) =>
  reading((limit, cursor) =>
    Effect.map(asked((client) => client["activity writes"]({ limit, ...(only === null ? {} : { account: only }), ...(cursor === undefined ? {} : { cursor }) })), ({ writes, cursor: next, journalSince, registrations = [] }) => {
      journal.registrations = registrations;
      journal.since = journalSince === undefined ? null : timeOf(journalSince);
      return { entries: writes.map((write) => ({ ...write, id: write.attemptId })), cursor: next };
    }),
  );

const listChanges = (account: string) =>
  reading((limit, cursor) =>
    Effect.map(asked((client) => client["activity list"]({ account, limit, ...(cursor === undefined ? {} : { cursor }) })), ({ changes, cursor: next }: ActivityPage) => ({ entries: changes.map((change) => ({ ...change, id: change.change })), cursor: next })),
  );

const listDevice = Effect.map(asked((client) => client["activity device"]({})), ({ attempts, registrations = [] }) => ({ attempts, registrations }));

const listProfiles = Effect.map(asked((client) => client["client list"]({ profilesOnly: true })), ({ profiles }) => profiles);

const orNone = <A>(effect: Effect.Effect<ReadonlyArray<A>, CatalogError>) => Effect.orElseSucceed(effect, (): ReadonlyArray<A> => []);

const limitWords = (accounts: ReadonlyArray<string>) =>
  Effect.map(
    Effect.forEach(accounts, (account) => Effect.map(orNone(readLimits(account)), (limits) => [account, limits] as const)),
    (read): Names["limit"] => {
      const held = new Map<string, ReadonlyArray<LimitRow>>(read);
      return ({ account, key, name }) => held.get(account)?.find((limit) => limit.key === key && limit.name === name) ?? null;
    },
  );

const listSites = Effect.map(asked((client) => client["integration list"]({})), ({ integrations }) => integrations);

const closing: ReadonlySet<CatalogError["_tag"]> = new Set(["StoreLocked", "StoreMissing", "StoreRefused"]);

const unreadOf = (error: CatalogError, failed: string) => ({ text: failureText(error, { ...places.account, failed }), closed: closing.has(error._tag) });

const nothing: Held<Listed & { readonly id: string }> = { entries: [], cursor: null, stuck: false };

export const readActivity = ({ depths, further, only }: Reach): Effect.Effect<Known> =>
  Effect.gen(function* () {
    const journal: Journal = { since: null, registrations: [] };
    const [writes, device, accounts, profiles] = [
      yield* Effect.result(Effect.catchIf(anew(listWrites(journal, only), depths["writes"], further === "writes"), (error) => only !== null && missingAccount(error), () => Effect.succeed(nothing))),
      yield* Effect.result(Effect.map(listDevice, ({ attempts, registrations }) => ({ attempts: attempts.filter((attempt) => only === null || (isListedAttempt(attempt) && accountIn(attempt) === only)), registrations }))),
      yield* Effect.result(listKnownAccounts),
      yield* Effect.result(listProfiles),
    ];
    const known: AccountList["accounts"] = Result.getOrElse(accounts, () => []);
    const settings = yield* Effect.forEach(known.filter(({ selector }) => only === null || selector === only), ({ selector }) => Effect.map(Effect.result(anew(listChanges(selector), depths[settingsOf(selector)], further === settingsOf(selector))), (read) => ({ account: selector, read })));
    const written = Result.isSuccess(writes) ? writes.success.entries : [];
    const sites: Known["sites"] = Object.fromEntries((yield* orNone(listSites)).map(({ integration, label, logo }) => [integration, { label, logo }]));
    const limited = settings.flatMap(({ account, read }) => (Result.isSuccess(read) && read.success.entries.some(({ setting }) => setting === "limit") ? [account] : []));
    const siteOf = (integration: string | null) => (integration === null ? null : (sites[integration]?.label ?? null));
    const assistantOr = (gone: string) => (id: string) => {
      const name = nameOf(Result.getOrElse(profiles, () => []).find((profile) => profile.id === id) ?? { id });
      return name === id && Result.isSuccess(profiles) && !profiles.success.some((profile) => profile.id === id) ? gone : name;
    };
    const headingOf = assistantOr(activityCopy.goneAssistant.heading);
    const attempts = Result.isSuccess(device) ? device.success.attempts : [];
    const given = new Map([...journal.registrations, ...(Result.isSuccess(device) ? device.success.registrations : [])].map(({ clientId, name }) => [clientId, name]));
    const callers = [
      ...written.map(writerOf),
      ...settings.flatMap(({ read }) => (Result.isSuccess(read) ? read.success.entries : [])).map(makerOf),
      ...attempts.map(makerOf),
    ];
    const shownAs = ({ key, shown }: Caller) => {
      if (shown === null) return [];
      if (shown !== "unnamed" && "profile" in shown) return [[key, { id: shown.profile, name: headingOf(shown.profile), named: null }] as const];
      const named = shown === "unnamed" ? null : (given.get(shown.clientId) ?? null);
      return [[key, { id: key, name: named === null ? activityCopy.unnamedAssistant.heading : quoted(named), named }] as const];
    };
    const names: Names = {
      site: siteOf,
      siteOf: (account) => siteOf(known.find(({ selector }) => selector === account)?.integration ?? written.find((write) => write.account === account)?.integration ?? null),
      assistant: assistantOr(activityCopy.goneAssistant.inSentence),
      registration: (clientId) => given.get(clientId) ?? null,
      program: (id) => nameOf({ id }),
      limit: yield* limitWords(limited),
    };
    const sources: Record<string, Loaded> = {};
    if (Result.isSuccess(writes)) sources["writes"] = { entries: writes.success.entries.map((write) => writeRow(write, names)), cursor: writes.success.cursor };
    if (Result.isSuccess(device)) sources["device"] = { entries: attempts.map((attempt) => deviceRow(attempt, names)), cursor: null };
    for (const { account, read } of settings) if (Result.isSuccess(read)) sources[settingsOf(account)] = { entries: read.success.entries.map((change) => changeRow(change, names)), cursor: read.success.cursor };
    const unreadSettings = Result.isFailure(accounts) ? accounts.failure : settings.flatMap(({ read }) => (Result.isFailure(read) ? [read.failure] : []))[0];
    const failures = [
      ...(Result.isFailure(writes) ? [{ error: writes.failure, failed: activityCopy.unread.writes }] : []),
      ...(unreadSettings === undefined ? [] : [{ error: unreadSettings, failed: activityCopy.unread.settings }]),
      ...(Result.isFailure(device) ? [{ error: device.failure, failed: activityCopy.unread.device }] : []),
    ];
    return {
      sources,
      accounts: Object.fromEntries(known.map(({ selector, label, integration, state }) => [selector, { label, integration, connected: removable(state) }])),
      sites,
      callers: Object.fromEntries(callers.flatMap(shownAs)),
      unread: failures.map(({ error, failed }) => unreadOf(error, failed)),
      stuck: (Result.isSuccess(writes) && writes.success.stuck) || settings.some(({ read }) => Result.isSuccess(read) && read.success.stuck),
      since: journal.since,
    };
  });
