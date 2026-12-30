import { type CatalogError, type Detail, invalidInput } from "@ownmcp.dev/contracts/errors";
import { type ImportedAccount, type ImportItem, type ImportOutcome, type ImportSkip, type PortableAccount, portableFormat, type PortableLimit, PortableSettings, portableVersion, type SettingsImported } from "@ownmcp.dev/contracts/portable-settings";
import { Rule, type Schedule } from "@ownmcp.dev/contracts/schedule";
import type { LimitChange, ScheduleChange } from "@ownmcp.dev/contracts/settings";
import { grantDenied } from "@ownmcp.dev/core/grant";
import { Effect, Option, Schema } from "effect";
import { Accounts } from "./admission.ts";
import { listAccounts } from "./catalog-actions.ts";
import { Principal } from "./profiles.ts";
import { setLimit, setSchedule, settled } from "./settings-actions.ts";
import { SettingsStores } from "./settings.ts";

const ownerOnly = Principal.use((caller) => (caller._tag === "Owner" ? Effect.void : Effect.fail(grantDenied)));

const connectedAccounts = Effect.gen(function* () {
  const { accounts } = yield* listAccounts;
  const connected = yield* (yield* Accounts).current;
  return accounts.filter(({ selector }) => connected.some((held) => held.kind === "account" && held.account === selector));
});

const savedOf = (account: string) =>
  Effect.gen(function* () {
    const settings = yield* SettingsStores;
    const targets = yield* settings.targets(account);
    if (Option.isNone(targets)) return {};
    const saved = yield* settled(settings.use(account, ({ limits, schedule }) => Effect.all({ limits: limits.saved(account), schedule: schedule.saved(account) })));
    const limits = targets.value.flatMap(({ key, name }) => saved.limits.filter((limit) => limit.key === key && limit.name === name));
    if (Option.isNone(saved.schedule)) return { limits };
    const { on, closedDates, rules } = saved.schedule.value;
    return { limits, schedule: { on, closedDates, rules: rules.map(({ rule }) => rule) } };
  });

export const exportSettings = Effect.gen(function* () {
  yield* ownerOnly;
  const accounts = yield* Effect.forEach(yield* connectedAccounts, ({ selector, integration, label }) =>
    Effect.map(savedOf(selector), (saved): PortableAccount => ({ account: selector, integration, label, ...saved })),
  );
  const file: PortableSettings = { format: portableFormat, version: portableVersion, accounts };
  return file;
});

const refusedFile = (path: string, text: string, ...details: ReadonlyArray<Detail>) => Effect.fail<CatalogError>({ _tag: "InputInvalid", details: [{ origin: "core", text }, ...details], paths: [path] });

const decodeFile = Schema.decodeUnknownEffect(PortableSettings, { onExcessProperty: "error" });

const twice = <A>(items: ReadonlyArray<A>, same: (one: A, other: A) => boolean) => items.findIndex((item, at) => items.findIndex((other) => same(item, other)) !== at);

const sameTarget = (one: Pick<PortableLimit, "key" | "name">, other: Pick<PortableLimit, "key" | "name">) => one.key === other.key && one.name === other.name;

const readFile = (input: Schema.JsonObject) =>
  Effect.gen(function* () {
    const { format, version } = input;
    if (format !== portableFormat) return yield* refusedFile("/format", "This is no settings file of OwnMCP, so nothing was imported. Create one with settings export.");
    if (typeof version === "number" && version > portableVersion) return yield* refusedFile("/version", "This file was made by a newer version of OwnMCP, so nothing was imported. Update OwnMCP, then import it again.");
    const file = yield* decodeFile(input).pipe(
      Effect.mapError((error): CatalogError => {
        const refused = invalidInput(error);
        return { ...refused, details: [{ origin: "core", text: "The file differs from what settings export writes, so nothing was imported. Correct the named place, then import it again." }, ...refused.details] };
      }),
    );
    const doubled = twice(file.accounts, (one, other) => one.account === other.account);
    if (doubled !== -1) return yield* refusedFile(`/accounts/${doubled}/account`, "The file names an account twice, so nothing was imported. Keep one entry for each account, then import it again.", { origin: "caller", text: file.accounts[doubled]?.account ?? "" });
    for (const [at, { limits = [] }] of file.accounts.entries()) {
      const repeated = twice(limits, sameTarget);
      if (repeated !== -1) return yield* refusedFile(`/accounts/${at}/limits/${repeated}`, "The file names a limit of one account twice, so nothing was imported. Keep one value for each limit, then import it again.");
    }
    return file;
  });

const skipped = (reason: ImportSkip): ImportOutcome => ({ status: "skipped", reason });

const inFile = (account: number, item: string, path: string) => `/accounts/${account}${path === "/account" ? "" : item}${path.replace(/^\/rules\/(\d+)\/rule/u, "/rules/$1")}`;

const outcomeOf = <R>(at: number, item: string, change: Effect.Effect<LimitChange | ScheduleChange, CatalogError, R>) =>
  change.pipe(
    Effect.map((made): ImportOutcome => (made.status === "applied" ? { status: "applied", change: made.receipt.change } : { status: "unchanged" })),
    Effect.catchTag("SettingsConflict", () => Effect.succeed(skipped("conflict"))),
    Effect.catchTag("InputInvalid", ({ details, paths = [] }) => Effect.succeed<ImportOutcome>({ status: "refused", text: details.map(({ text }) => text).join(" "), paths: paths.map((path) => inFile(at, item, path)) })),
  );

const importLimit = (account: string, { key, name, limit }: PortableLimit) =>
  Effect.gen(function* () {
    const settings = yield* SettingsStores;
    const { revision } = yield* settled(settings.use(account, ({ limits }) => limits.show({ account, key, name })));
    return yield* setLimit({ account, key, ...(name === null ? {} : { name }), limit, expectedRevision: revision });
  });

const sameRule = Schema.toEquivalence(Rule);

const identified = (rules: ReadonlyArray<Rule>, current: ReadonlyArray<{ readonly id: string; readonly rule: Rule }>) => {
  const free = [...current];
  return rules.map((rule) => {
    const at = free.findIndex((held) => sameRule(held.rule, rule));
    const [held] = at === -1 ? [] : free.splice(at, 1);
    return held === undefined ? { rule } : { id: held.id, rule };
  });
};

const sameDates = (one: ReadonlyArray<string>, other: ReadonlyArray<string>) => JSON.stringify([...one].sort()) === JSON.stringify([...other].sort());

const importSchedule = (account: string, { on, closedDates, rules }: Schedule) =>
  Effect.gen(function* () {
    const settings = yield* SettingsStores;
    const current = yield* settled(settings.use(account, ({ schedule }) => schedule.show(account)));
    return yield* setSchedule({ account, on, closedDates: sameDates(closedDates, current.closedDates) ? current.closedDates : closedDates, rules: identified(rules, current.rules), expectedRevision: current.revision });
  });

const stops = { StoreLocked: "storeLocked", StoreMissing: "storeLocked", StoreRefused: "storeLocked", StorageFull: "storageFull", NotSaved: "notSaved" } as const;

const makeRun = () => {
  let applied = false;
  let stopped: ImportSkip | undefined;
  return <R>(item: Effect.Effect<ImportOutcome, CatalogError, R>) =>
    Effect.suspend(() => (stopped === undefined ? item : Effect.succeed(skipped(stopped)))).pipe(
      Effect.tap(({ status }) =>
        Effect.sync(() => {
          applied ||= status === "applied";
        }),
      ),
      Effect.catchTag(["StoreLocked", "StoreMissing", "StoreRefused", "StorageFull", "NotSaved"], (error) =>
        Effect.suspend(() => {
          if (!applied) return Effect.fail(error);
          stopped = stops[error._tag];
          return Effect.succeed(skipped(stopped));
        }),
      ),
    );
};

export const importSettings = (input: Schema.JsonObject) =>
  Effect.gen(function* () {
    yield* ownerOnly;
    const file = yield* readFile(input);
    const settings = yield* SettingsStores;
    const connected = yield* connectedAccounts;
    const run = makeRun();
    const accounts = yield* Effect.forEach(file.accounts, ({ account, integration, label, limits = [], schedule }, position) =>
      Effect.gen(function* () {
        const here = connected.filter((held) => held.integration === integration);
        const held = here.find(({ selector }) => selector === account);
        const targets = held === undefined ? Option.none() : yield* settings.targets(account);
        const items: Array<ImportItem> = [];
        const missing = skipped(held === undefined ? "unknownAccount" : "uncoveredAccount");
        for (const [at, limit] of limits.entries()) {
          const { key, name } = limit;
          const named = Option.match(targets, { onNone: () => missing, onSome: (known) => (known.some((target) => sameTarget(target, limit)) ? undefined : skipped("unknownLimit")) });
          items.push({ setting: "limit", key, name, outcome: yield* run(named === undefined ? outcomeOf(position, `/limits/${at}`, importLimit(account, limit)) : Effect.succeed(named)) });
        }
        if (schedule !== undefined) items.push({ setting: "schedule", outcome: yield* run(Option.isNone(targets) ? Effect.succeed(missing) : outcomeOf(position, "/schedule", importSchedule(account, schedule))) });
        if (held !== undefined && held.label !== label) items.push({ setting: "label", outcome: skipped("labelsNotImported") });
        const imported: ImportedAccount = { account, label, items, ...(held === undefined ? { accountsHere: here.map((other) => ({ account: other.selector, label: other.label })) } : {}) };
        return imported;
      }),
    );
    const result: SettingsImported = { accounts };
    return result;
  });
