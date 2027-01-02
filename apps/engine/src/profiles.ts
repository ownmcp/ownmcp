import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { type ClientProfile as Profile, ClientProfile } from "@ownmcp.dev/actions/registry";
import type { CatalogError } from "@ownmcp.dev/contracts/errors";
import { defaultProfile, ProfileId } from "@ownmcp.dev/contracts/profile";
import { type Entry, Grant, type GrantAccess, type GrantSave, type Level, type Principal as GrantPrincipal, type Registration } from "@ownmcp.dev/contracts/grant";
import { type CurrentTool, grantDenied, idOf, type Resource, resourceLevel } from "@ownmcp.dev/core/grant";
import { fullOf } from "@ownmcp.dev/mirror/storage-authority";
import { Clock, Context, Data, DateTime, Effect, Exit, Layer, Option, Schema, Semaphore, Stream, SubscriptionRef } from "effect";
import type { Inventory } from "./accounts.ts";
import { Accounts } from "./admission.ts";
import { type Affected, EventAuthority } from "./events/authority.ts";
import { AuthorityGate, makeGate } from "./gate.ts";
import { type CurrentGrant, GrantGeneration, keyOf } from "./grant-generation.ts";
import { copyOf, isAbsent, keepCopy, replaceFile } from "./staged-file.ts";
import { during, idleTurn, quietWithin, type Turn } from "./turn.ts";

export type Connection = { readonly open: () => boolean; readonly during: <F>(refused: F) => <A, E, R>(work: Effect.Effect<A, E, R>) => Effect.Effect<A, E | F, R> };

export const closedConnection: Connection = { open: () => false, during: (refused) => () => Effect.fail(refused) };

export type Entries = { readonly [program: string]: ReadonlyArray<string> };

export type Ending = { readonly program: string; readonly entries: Entries; readonly withOthers: boolean };

export type Ended = { readonly profiles: ReadonlyArray<string>; readonly others: ReadonlyArray<string>; readonly stray: string | undefined };

export type Returning = { readonly returning: ReadonlyArray<string>; readonly unread: ReadonlyArray<string> };

export class ProfileShared extends Data.TaggedError("ProfileShared")<{ readonly others: ReadonlyArray<string> }> {}

export type Trial = <A, E, R>(work: (ready: Effect.Effect<void, CatalogError>) => Effect.Effect<A, E, R>, connected: (result: A) => boolean) => Effect.Effect<A, E | CatalogError, R>;

export type Profiles = {
  readonly all: Effect.Effect<readonly Profile[]>;
  readonly find: (id: string) => Effect.Effect<Option.Option<Profile>>;
  readonly changes: (id: string) => Stream.Stream<Profile>;
  readonly chosenFor: (program: string) => Effect.Effect<string>;
  readonly open: (id: string, program: string) => Effect.Effect<void, CatalogError>;
  readonly connectionOf: (id: string) => Effect.Effect<Connection>;
  readonly programsOf: Effect.Effect<(id: string) => ReadonlyArray<string>>;
  readonly returningWith: (id: string, program: string, entries: Entries, unread: ReadonlyArray<string>) => Effect.Effect<Returning>;
  readonly disconnect: <A, E, R>(ending: Ending, leaving: (ended: Ended) => Effect.Effect<A, E, R>) => Effect.Effect<{ readonly ended: Ended; readonly left: A }, CatalogError | ProfileShared | E, R>;
  readonly givenUp: (programs: ReadonlyArray<string>, ids: ReadonlyArray<string>) => Effect.Effect<void>;
  readonly trying: (id: string, program: string) => Effect.Effect<Trial>;
  readonly setGroup: (id: string, desktopControl: boolean) => Effect.Effect<Profile, CatalogError>;
  readonly used: (id: string, label: Option.Option<string>) => Effect.Effect<void>;
  readonly answered: (id: string) => Effect.Effect<void>;
  readonly current: (principal: GrantPrincipal) => Effect.Effect<CurrentGrant>;
  readonly grant: (principal: GrantPrincipal) => Effect.Effect<Grant>;
  readonly grants: (principal: GrantPrincipal) => Stream.Stream<Grant>;
  readonly access: (principal: GrantPrincipal) => Effect.Effect<GrantAccess, CatalogError>;
  readonly save: (save: GrantSave, inventory: Effect.Effect<Inventory, CatalogError>) => Effect.Effect<GrantAccess, CatalogError>;
  readonly forget: (accounts: ReadonlyArray<string>) => Effect.Effect<void, CatalogError>;
};

type Held = {
  readonly profiles: readonly Profile[];
  readonly grants: readonly Grant[];
  readonly lost?: true;
  readonly chosen?: { readonly [program: string]: string };
  readonly connected?: { readonly [program: string]: ReadonlyArray<string> };
};

type Numbers = { readonly grantCounter: GrantGeneration; readonly grantGenerations: { readonly [principal: string]: GrantGeneration } };

type Numbered = Held & Numbers;

export const stdio = (profile: string): GrantPrincipal => ({ entry: "stdio", profile });

export const tailscale = ({ issuer, clientId }: Registration): GrantPrincipal => ({ entry: "tailscale", issuer, clientId });

export const closedGrant = (principal: GrantPrincipal): Grant => ({ principal, selection: { kind: "namedAccounts" }, newTools: "level", known: [], entries: [] });

export const freshGrant = (principal: GrantPrincipal): Grant => ({ principal, selection: { kind: "allAccounts", defaultLevel: "readWrite" }, newTools: "level", known: [], entries: [] });

export const opensNothing = ({ selection, entries }: Grant) => (selection.kind === "namedAccounts" || selection.defaultLevel === "none") && entries.every(({ level }) => level === "none");

const holds = (grant: Grant, principal: GrantPrincipal) => keyOf(grant.principal) === keyOf(principal);

const sameResource = (one: Resource | Entry, other: Resource | Entry) => one.kind === other.kind && idOf(one) === idOf(other) && one.integration === other.integration;

const firstOfEach = (entries: ReadonlyArray<Entry>) => entries.filter((entry, index) => entries.findIndex((other) => sameResource(other, entry)) === index);

const settled = (profiles: readonly Profile[], grants: readonly Grant[]) => {
  const placed = grants.filter(({ principal }) => principal.entry !== "stdio" || profiles.some(({ id }) => id === principal.profile));
  const first = placed.filter((grant, index) => placed.findIndex((other) => holds(other, grant.principal)) === index);
  const held: Held = {
    profiles,
    grants: [
      ...profiles.map((profile) => first.find((grant) => holds(grant, stdio(profile.id))) ?? closedGrant(stdio(profile.id))),
      ...first.filter(({ principal }) => principal.entry !== "stdio"),
    ].map((grant) => ({ ...grant, entries: firstOfEach(grant.entries) })),
  };
  return { held, dropped: { "grants without a profile": grants.length - placed.length, "duplicate grants": placed.length - first.length } };
};

const opened = (state: Held, id: string): Held => ({
  ...state,
  profiles: [...state.profiles, { id, desktopControl: state.lost !== true }],
  grants: [...state.grants, (state.lost === true ? closedGrant : freshGrant)(stdio(id))],
});

const initial = opened({ profiles: [], grants: [] }, defaultProfile);

const closed = opened({ profiles: [], grants: [], lost: true }, defaultProfile);

const unionOf = (...names: ReadonlyArray<ReadonlyArray<string>>) => [...new Set(names.flat())];

const chosenIn = ({ chosen }: Held, program: string) => chosen?.[program] ?? program;

const hasProfile = ({ profiles }: Held, id: string) => profiles.some((profile) => profile.id === id);

const isDisconnected = ({ profiles }: Held, id: string) => profiles.some((profile) => profile.id === id && profile.disconnected === true);

const isOpen = (state: Held, id: string) => hasProfile(state, id) && !isDisconnected(state, id);

const closedIn = (profiles: readonly Profile[], closes: (id: string) => boolean): readonly Profile[] => profiles.map((profile) => (closes(profile.id) ? { ...profile, disconnected: true } : profile));

const reconnected = ({ disconnected: _, ...profile }: Profile): Profile => profile;

const connectedTo = (state: Held, program: string): ReadonlyArray<string> => state.connected?.[program] ?? [chosenIn(state, program)];

const usersIn = (state: Held, id: string, entries: Entries = {}) => [
  ...new Set([
    ...Object.entries(state.chosen ?? {}).flatMap(([program, chosen]) => (chosen === id && connectedTo(state, program).includes(id) ? [program] : [])),
    ...Object.entries(entries).flatMap(([program, named]) => (named.includes(id) ? [program] : [])),
  ]),
];

const endingIn = (state: Held, { program, entries }: Ending): Ended => {
  const given = connectedTo(state, program);
  const profiles = unionOf(given, entries[program] ?? []).filter((id) => hasProfile(state, id) && !isDisconnected(state, id));
  const othersOn = (id: string) => usersIn(state, id, entries).filter((other) => other !== program);
  return { profiles, others: unionOf(...profiles.map(othersOn)), stray: profiles.find((id) => !given.includes(id) && othersOn(id).length === 0) };
};

const holdersOf = (state: Held, ids: ReadonlyArray<string>) => Object.keys({ ...state.chosen, ...state.connected }).filter((program) => connectedTo(state, program).some((id) => ids.includes(id)));

const endedIn = (state: Held, program: string, ended: ReadonlyArray<string>): Held =>
  ended.length === 0 && (state.connected?.[program] ?? []).length === 0
    ? state
    : { ...state, profiles: closedIn(state.profiles, (id) => ended.includes(id)), connected: { ...state.connected, [program]: [] } };

const givenUpIn = (state: Held, programs: ReadonlyArray<string>, ids: ReadonlyArray<string>): Held => ({
  ...state,
  connected: { ...state.connected, ...Object.fromEntries(programs.map((program) => [program, connectedTo(state, program).filter((id) => !ids.includes(id))])) },
});

const chosenBy = (state: Held, id: string, program: string): Held => {
  const held = hasProfile(state, id) ? state : opened(state, id);
  return {
    ...held,
    profiles: held.profiles.map((profile) => (profile.id === id ? reconnected(profile) : profile)),
    chosen: { ...state.chosen, [program]: id },
    connected: { ...state.connected, [program]: unionOf(state.chosen?.[program] === undefined ? [] : connectedTo(state, program), [id]) },
  };
};

const withKey = <A>(record: { readonly [key: string]: A } | undefined, key: string, value: A | undefined): { readonly [key: string]: A } => {
  const { [key]: _, ...others } = record ?? {};
  return value === undefined ? others : { ...others, [key]: value };
};

const returnedTo = (before: Held, state: Held, id: string, program: string): Held => {
  if (state.connected?.[program]?.includes(id) !== true) return state;
  const former = before.profiles.find((profile) => profile.id === id);
  return {
    ...state,
    profiles: state.profiles.flatMap((profile) => {
      if (profile.id !== id) return [profile];
      if (former === undefined) return [];
      return [former.disconnected === true ? { ...former, desktopControl: profile.desktopControl } : profile];
    }),
    grants: former === undefined ? state.grants.filter((grant) => !holds(grant, stdio(id))) : state.grants,
    chosen: withKey(state.chosen, program, before.chosen?.[program]),
    connected: withKey(state.connected, program, before.connected?.[program]),
  };
};

const grantOf = (state: Held, principal: GrantPrincipal) => state.grants.find((grant) => holds(grant, principal));

const effective = (state: Held, principal: GrantPrincipal, closed: Grant) => {
  switch (principal.entry) {
    case "stdio":
      return isDisconnected(state, principal.profile) ? closed : grantOf(state, principal);
    case "desktop":
      return grantOf(state, principal);
    case "tailscale":
      return closed;
    default:
      return principal satisfies never;
  }
};

const inForce = (state: Held): ReadonlyMap<string, Grant> => {
  const principals: ReadonlyArray<GrantPrincipal> = [{ entry: "desktop" }, ...state.profiles.map(({ id }) => stdio(id))];
  return new Map(
    principals.flatMap((principal) => {
      const grant = effective(state, principal, closedGrant(principal));
      return grant === undefined ? [] : [[keyOf(principal), grant] as const];
    }),
  );
};

const isUnchanged = (before: Grant | undefined, after: Grant | undefined) => before === after || (before !== undefined && after !== undefined && revisionOf(before) === revisionOf(after));

const numbered = ({ grantCounter, grantGenerations, ...state }: Held & Partial<Numbers>, now: number): Numbered => {
  const start = grantCounter ?? GrantGeneration.make(now);
  const kept = grantCounter === undefined ? {} : (grantGenerations ?? {});
  return { ...state, grantCounter: start, grantGenerations: Object.fromEntries([...inForce(state).keys()].map((principal) => [principal, kept[principal] ?? start])) };
};

const renumbered = (before: Numbered, next: Held): Numbered => {
  const [held, given] = [inForce(before), inForce(next)];
  const changed = [...new Set([...held.keys(), ...given.keys()])].filter((principal) => !isUnchanged(held.get(principal), given.get(principal)));
  const grantGenerations = { ...before.grantGenerations, ...Object.fromEntries(changed.map((principal, index) => [principal, GrantGeneration.make(before.grantCounter + index + 1)])) };
  return {
    ...next,
    grantCounter: GrantGeneration.make(before.grantCounter + changed.length),
    grantGenerations: Object.fromEntries(Object.entries(grantGenerations).filter(([principal]) => given.has(principal))),
  };
};

const Legacy = Schema.Struct({
  principal: Grant.fields.principal,
  selection: Grant.fields.selection,
  tools: Schema.Union([Schema.Struct({ kind: Schema.Literal("all") }), Schema.Struct({ kind: Schema.Literals(["allExcept", "named"]), names: Schema.Array(Schema.String) })]),
  entries: Grant.fields.entries,
});

type Legacy = typeof Legacy.Type;

const storedOf = <S extends Schema.Top>(grant: S) => Schema.fromJsonString(Schema.Struct({ profiles: Schema.Array(ClientProfile), grants: Schema.optionalKey(Schema.Array(grant)), lost: Schema.optionalKey(Schema.Literal(true)), chosen: Schema.optionalKey(Schema.Record(Schema.String, ProfileId)), connected: Schema.optionalKey(Schema.Record(Schema.String, Schema.Array(ProfileId))), grantCounter: Schema.optionalKey(GrantGeneration), grantGenerations: Schema.optionalKey(Schema.Record(Schema.String, GrantGeneration)) }));

const decodeStored = Schema.decodeUnknownEffect(storedOf(Schema.Union([Grant, Legacy])));

const encodeStored = Schema.encodeEffect(storedOf(Grant));

const isLegacy = (grant: Grant | Legacy): grant is Legacy => "tools" in grant;

const joining = (grant: Legacy, inventory: ReadonlyArray<Resource>): ReadonlyArray<Entry> => {
  const { selection } = grant;
  if (selection.kind !== "allAccounts") return [];
  const unheld = inventory.filter((resource) => resource.kind === "account" && !grant.entries.some((entry) => entry.kind === "account" && idOf(entry) === resource.account && entry.integration === resource.integration));
  return unheld.map((resource) => ({ kind: "account", account: idOf(resource), integration: resource.integration, level: selection.defaultLevel, exceptions: [] }));
};

export const migrated = (grant: Legacy, inventory: ReadonlyArray<Resource>): Grant => {
  const { tools, ...kept } = grant;
  switch (tools.kind) {
    case "all":
      return { ...kept, newTools: "level", known: [] };
    case "named":
      return { ...kept, newTools: "off", known: tools.names };
    case "allExcept":
      return {
        ...kept,
        selection: { kind: "namedAccounts" },
        newTools: "level",
        known: [],
        entries: [...kept.entries, ...joining(grant, inventory)].map((entry) => ({ ...entry, exceptions: [...new Set([...entry.exceptions, ...tools.names])] })),
      };
  }
};

const levelUnder = (grant: Grant, account: Resource): Level => grant.entries.find((entry) => sameResource(entry, account))?.level ?? (grant.selection.kind === "allAccounts" ? grant.selection.defaultLevel : "none");

const defaultOf = (grant: Grant) => (grant.selection.kind === "allAccounts" ? grant.selection.defaultLevel : undefined);

const accountsAt = (resources: ReadonlyArray<Resource>) => resources.filter((resource) => resource.kind === "account");

const entryAt = (resource: Pick<Resource & { readonly kind: "account" }, "account" | "integration">, level: Level, exceptions: ReadonlyArray<string>): Entry => ({ kind: "account", account: resource.account, integration: resource.integration, level, exceptions });

const selected = ({ grant, edit }: GrantSave): Grant => ({
  ...grant,
  selection: grant.selection.kind === "allAccounts" && edit.removed.length > 0 ? { kind: "namedAccounts" } : grant.selection,
  entries: grant.entries.filter((entry) => !edit.removed.some((removed) => sameResource(removed, entry))),
});

const isAmong = (resources: ReadonlyArray<Resource>, resource: Resource | Entry) => resources.some((present) => sameResource(present, resource));

const levels: ReadonlyArray<Level> = ["none", "read", "readWrite"];

const lower = (one: Level, other: Level): Level => (levels.indexOf(one) < levels.indexOf(other) ? one : other);

const narrowed = (saved: Grant, grant: Grant, entry: Entry): ReadonlyArray<Entry> => {
  const held = saved.entries.find((other) => sameResource(other, entry));
  const sent = grant.entries.find((other) => sameResource(other, entry));
  const level = lower(resourceLevel(saved, entry), resourceLevel(grant, entry));
  const exceptions = unionOf(held?.exceptions ?? [], sent?.exceptions ?? []);
  if (held !== undefined) return sent !== undefined || (entry.kind === "account" && defaultOf(grant) !== undefined) ? [{ ...entry, level, exceptions }] : [];
  const fallback = resourceLevel({ ...grant, entries: [] }, entry);
  const capped = lower(level, fallback);
  return capped !== fallback || (capped !== "none" && exceptions.length > 0) ? [{ ...entry, level: capped, exceptions }] : [];
};

const withoutOpening = (saved: Grant, grant: Grant, resources: ReadonlyArray<Resource>): Grant => {
  const omitted = saved.entries.filter((entry) => !isAmong(resources, entry) && !grant.entries.some((sent) => sameResource(sent, entry)));
  return { ...grant, entries: [...grant.entries, ...omitted].flatMap((entry) => (isAmong(resources, entry) ? [entry] : narrowed(saved, grant, entry))) };
};

const filled = (saved: Grant, grant: Grant, { edit }: GrantSave, resources: ReadonlyArray<Resource>): ReadonlyArray<Entry> => {
  if (grant.selection.kind === saved.selection.kind && defaultOf(grant) === defaultOf(saved)) return grant.entries;
  const unheld = accountsAt(resources).filter((account) => !grant.entries.some((entry) => sameResource(entry, account)) && !edit.removed.some((removed) => sameResource(removed, account)));
  return [...grant.entries, ...unheld.map((account) => saved.entries.find((entry) => sameResource(entry, account)) ?? entryAt(account, levelUnder(saved, account), []))];
};

const declined = (saved: Grant, grant: Grant, { edit }: GrantSave, { resources, tools, unseen }: Pick<Inventory, "resources" | "tools" | "unseen">) => {
  const added = saved.newTools === "off" ? grant.known.filter((name) => !saved.known.includes(name)) : [];
  const lateIn = (held: ReadonlyArray<CurrentTool>, { integration }: Resource | Entry) =>
    saved.newTools === "off" && grant.newTools === "level" ? held.flatMap((tool) => (tool.integration === integration && !saved.known.includes(tool.name) ? [tool.name] : [])) : [];
  return (resource: Resource | Entry) =>
    isAmong(resources, resource)
      ? unionOf(added.filter((name) => !edit.accepted.some((accepted) => sameResource(accepted.resource, resource) && accepted.names.includes(name))), lateIn(unseen, resource))
      : unionOf(added, lateIn(tools, resource));
};

const excepted = (saved: Grant, grant: Grant, entries: ReadonlyArray<Entry>, { edit }: GrantSave): ReadonlyArray<Entry> => {
  const kept = entries.map((entry) => ({ ...entry, exceptions: unionOf(saved.entries.find((held) => sameResource(held, entry))?.exceptions ?? [], entry.exceptions) }));
  const defaultLevel = defaultOf(grant);
  if (defaultLevel === undefined) return kept;
  const omitted = saved.entries.filter((held) => held.kind === "account" && held.exceptions.length > 0 && !entries.some((entry) => sameResource(entry, held)) && !edit.removed.some((removed) => sameResource(removed, held)));
  return [...kept, ...omitted.map((held) => ({ ...held, level: defaultLevel }))];
};

const isHeld = (entries: ReadonlyArray<Entry>, account: Resource) => entries.some((entry) => sameResource(entry, account));

const capped = (saved: Grant, grant: Grant, account: Resource): ReadonlyArray<Entry> => {
  const defaultLevel = defaultOf(grant);
  if (account.kind !== "account" || defaultLevel === undefined || isHeld([...saved.entries, ...grant.entries], account)) return [];
  const level = lower(levelUnder(saved, account), defaultLevel);
  return level === defaultLevel ? [] : [entryAt(account, level, [])];
};

export const committed = (saved: Grant, save: GrantSave, { resources, tools, unseen, absent }: Inventory): Grant => {
  const opened = withoutOpening(saved, selected(save), resources);
  const grant = { ...opened, entries: [...opened.entries, ...absent.flatMap((account) => capped(saved, opened, account))] };
  const entries = filled(saved, grant, save, resources);
  if (saved.newTools === "level" && grant.newTools === "off") return { ...grant, known: unionOf(tools.map((tool) => tool.name)), entries: excepted(saved, grant, entries, save) };
  const exceptionsOf = declined(saved, grant, save, { resources, tools, unseen });
  const defaultLevel = defaultOf(grant);
  const defaulted = defaultLevel === undefined ? [] : accountsAt([...resources, ...absent]).filter((account) => !isHeld(entries, account));
  const joined = defaulted.flatMap((account) => {
    const exceptions = exceptionsOf(account);
    return exceptions.length === 0 || defaultLevel === undefined ? [] : [entryAt(account, defaultLevel, exceptions)];
  });
  return { ...grant, entries: [...entries.map((entry) => ({ ...entry, exceptions: unionOf(entry.exceptions, exceptionsOf(entry)) })), ...joined] };
};

const closedFor = (grant: Grant, entry: Entry): ReadonlyArray<Entry> => {
  const defaultLevel = defaultOf(grant);
  if (entry.kind !== "account" || defaultLevel === undefined || defaultLevel === "none") return [];
  return lower(entry.level, defaultLevel) !== defaultLevel || entry.exceptions.length > 0 ? [entryAt(entry, "none", [])] : [];
};

export const withoutAccounts = (grant: Grant, accounts: ReadonlyArray<string>): Grant => {
  const next = { ...grant, entries: grant.entries.flatMap((entry) => (entry.kind === "account" && accounts.includes(entry.account) ? closedFor(grant, entry) : [entry])) };
  return isUnchanged(grant, next) ? grant : next;
};

const unnamedIn = (saved: Grant, next: Grant, uninstalled: ReadonlyArray<Resource>) =>
  saved.newTools === "off" && next.newTools === "level" ? unionOf(uninstalled.flatMap((account) => (resourceLevel(next, account) === "none" ? [] : [account.integration]))) : [];

const encodeGrant = Schema.encodeSync(Schema.toCodecJson(Grant));

export const revisionOf = (grant: Grant) => createHash("sha256").update(JSON.stringify(encodeGrant(grant))).digest("base64url");

export const accessOf = (grant: Grant): GrantAccess => ({ grant, revision: revisionOf(grant) });

const conflict: CatalogError = { _tag: "SettingsConflict", read: "client access" };

const unknownProfile = (id: string): CatalogError => ({ _tag: "InputInvalid", details: [{ origin: "core", text: "No client profile has this name on this device." }, { origin: "caller", text: id }] });

export const unknownAssistant: CatalogError = { _tag: "InputInvalid", details: [{ origin: "core", text: "OwnMCP holds no access for this assistant." }] };

export const unknownPrincipal = (principal: GrantPrincipal): CatalogError => {
  switch (principal.entry) {
    case "stdio":
      return unknownProfile(principal.profile);
    case "desktop":
    case "tailscale":
      return unknownAssistant;
  }
};

const twoEntries: CatalogError = { _tag: "InputInvalid", details: [{ origin: "core", text: "A grant holds one entry for each account or connection." }], paths: ["/grant/entries"] };

const newToolsUnnamed = (integrations: ReadonlyArray<string>): CatalogError => ({
  _tag: "InputInvalid",
  details: [
    { origin: "core", text: `New tools stay off, because OwnMCP cannot tell the new tools of an integration that is not installed. Not installed: ${integrations.join(", ")}.` },
    { origin: "core", text: "Install each of them again, take their accounts out of this grant, or delete those accounts. Then turn new tools on." },
  ],
  paths: ["/grant/newTools"],
});

export const regrantOf = (saved: Grant, request: GrantSave, inventory: Effect.Effect<Inventory, CatalogError>): Effect.Effect<Grant, CatalogError> =>
  Effect.gen(function* () {
    const { entries } = request.grant;
    if (firstOfEach(entries).length < entries.length) return yield* Effect.fail(twoEntries);
    if (revisionOf(saved) !== request.expectedRevision) return yield* Effect.fail(conflict);
    const current = yield* inventory;
    const next = withoutAccounts(committed(saved, request, current), current.erased);
    const unnamed = unnamedIn(saved, next, current.uninstalled);
    return unnamed.length > 0 ? yield* Effect.fail(newToolsUnnamed(unnamed)) : next;
  });

const unsaved: CatalogError = { _tag: "NotSaved" };

const endedMeanwhile: CatalogError = { _tag: "ConnectionEnded" };

export type Assistant = { readonly _tag: "Profile"; readonly profile: string } | ({ readonly _tag: "Registration" } & Registration);

export type ActionCaller = { readonly _tag: "Owner" } | Assistant;

export type Caller = ActionCaller | { readonly _tag: "Desktop" };

export class Principal extends Context.Service<Principal, ActionCaller>()("ownmcp/engine/Principal") {}

export const Stopping = Context.Reference<Effect.Effect<void>>("ownmcp/engine/Stopping", { defaultValue: () => Effect.never });

export const owner: ActionCaller = { _tag: "Owner" };

export const desktop: Caller = { _tag: "Desktop" };

export const actingAs = (profile: string): ActionCaller => ({ _tag: "Profile", profile });

const isActionCaller = (caller: Caller): caller is ActionCaller => caller._tag === "Owner" || caller._tag === "Profile" || caller._tag === "Registration";

export const actionCaller = Principal.use((caller: Caller) => (isActionCaller(caller) ? Effect.succeed(caller) : Effect.fail(grantDenied)));

const make = (held: SubscriptionRef.SubscriptionRef<Numbered>, save: (state: Numbered) => Effect.Effect<void, CatalogError>, gate: AuthorityGate, authority: EventAuthority): Profiles => {
  const find = (id: string) => Effect.map(SubscriptionRef.get(held), ({ profiles }) => Option.fromNullishOr(profiles.find((profile) => profile.id === id)));
  const current = (principal: GrantPrincipal) => {
    const closed = closedGrant(principal);
    return Effect.map(SubscriptionRef.get(held), (state): CurrentGrant => ({ grant: effective(state, principal, closed) ?? closed, generation: state.grantGenerations[keyOf(principal)] }));
  };
  const admits = (state: Held, principal: GrantPrincipal): boolean => {
    switch (principal.entry) {
      case "stdio":
        return hasProfile(state, principal.profile);
      case "desktop":
        return true;
      case "tailscale":
        return false;
    }
  };
  const turns = new Map<string, Turn>();
  const leaving = new Map<string, ReadonlyArray<Turn>>();
  const closedBy = new Map<string, Set<string>>();
  const oneEnding = Semaphore.makeUnsafe(1);
  const oneConnect = Semaphore.makeUnsafe(1);
  const onTrial = new Set<string>();
  const removals = new Map<string, Semaphore.Semaphore>();
  const removalOf = (program: string) => {
    const known = removals.get(program);
    if (known !== undefined) return known;
    const made = Semaphore.makeUnsafe(1);
    removals.set(program, made);
    return made;
  };
  const ends = new Map<string, number>();
  const endsOf = (id: string, program: string) => (ends.get(`profile ${id}`) ?? 0) + (ends.get(`program ${program}`) ?? 0);
  const counted = (programs: ReadonlyArray<string>, ids: ReadonlyArray<string>) =>
    Effect.sync(() => {
      for (const key of [...programs.map((program) => `program ${program}`), ...ids.map((id) => `profile ${id}`)]) ends.set(key, (ends.get(key) ?? 0) + 1);
    });
  const turnOf = (id: string) => {
    const known = turns.get(id);
    if (known !== undefined) return known;
    const made = idleTurn();
    turns.set(id, made);
    return made;
  };
  const dropped = (programs: ReadonlyArray<string>, ids: ReadonlyArray<string>) =>
    Effect.sync(() => {
      const ended = ids.map(turnOf);
      for (const id of ids) turns.set(id, idleTurn());
      for (const program of programs) leaving.set(program, [...(leaving.get(program) ?? []).filter(({ running }) => running > 0), ...ended]);
    });
  const remembered = (programs: ReadonlyArray<string>, ids: ReadonlyArray<string>) =>
    Effect.sync(() => {
      for (const program of programs) closedBy.set(program, new Set([...(closedBy.get(program) ?? []), ...ids]));
    });
  const connectedAgain = (id: string) => {
    if (!onTrial.has(id)) for (const ids of closedBy.values()) ids.delete(id);
  };
  const quietOf = (program: string) => Effect.suspend(() => Effect.forEach(leaving.get(program) ?? [], ({ quiet }) => quiet.await, { discard: true }));
  const stored = (state: Numbered) => renumbered(state, { ...state, profiles: closedIn(state.profiles, (each) => onTrial.has(each)) });
  const commit = <A, E = never>(update: (state: Held) => Effect.Effect<readonly [A, Held], CatalogError | E>) =>
    Effect.uninterruptible(
      SubscriptionRef.modifyEffect(held, (state) =>
        Effect.flatMap(update(state), ([answer, next]) => {
          if (next === state) return Effect.succeed([answer, state] as const);
          const changed = renumbered(state, next);
          return Effect.as(save(stored(changed)), [answer, changed] as const);
        }),
      ),
    );
  const change = (id: string, update: (profile: Profile) => Profile) =>
    commit((state) => {
      const current = state.profiles.find((profile) => profile.id === id);
      if (current === undefined) return Effect.fail(unknownProfile(id));
      const next = update(current);
      return Effect.succeed([next, { ...state, profiles: state.profiles.map((profile) => (profile.id === id ? next : profile)) }] as const);
    });
  const open: Profiles["open"] = (id, program) =>
    Effect.flatMap(SubscriptionRef.get(held), (state) =>
      isOpen(state, id) && chosenIn(state, program) === id && state.connected?.[program]?.includes(id) === true ? Effect.void : commit((current) => Effect.succeed([undefined, chosenBy(current, id, program)] as const)),
    ).pipe(Effect.tap(() => Effect.sync(() => connectedAgain(id))));
  return {
    all: Effect.map(SubscriptionRef.get(held), ({ profiles }) => profiles),
    find,
    changes: (id) =>
      SubscriptionRef.changes(held).pipe(
        Stream.map(({ profiles }): Profile => profiles.find((profile) => profile.id === id) ?? { id, desktopControl: false, disconnected: true }),
        Stream.changesWith((before, after) => before.desktopControl === after.desktopControl && before.disconnected === after.disconnected),
      ),
    chosenFor: (program) => Effect.map(SubscriptionRef.get(held), (state) => chosenIn(state, program)),
    open,
    connectionOf: (id) =>
      Effect.suspend(() => {
        const turn = turnOf(id);
        return Effect.map(SubscriptionRef.get(held), (state): Connection => {
          const served = isOpen(state, id);
          const open = () => served && turns.get(id) === turn;
          return { open, during: (refused) => during(turn, open, refused) };
        });
      }),
    programsOf: Effect.map(SubscriptionRef.get(held), (state) => (id) => usersIn(state, id)),
    returningWith: (id, program, entries, unread) =>
      Effect.map(SubscriptionRef.get(held), (state) => {
        if (!isDisconnected(state, id)) return { returning: [], unread: [] };
        const returning = usersIn(state, id, entries).filter((other) => other !== program);
        return { returning, unread: unread.filter((other) => other !== program && !returning.includes(other)) };
      }),
    disconnect: (ending, leaving) =>
      Effect.gen(function* () {
        const { program, withOthers } = ending;
        type Settled = { readonly ended: Ended; readonly given: ReadonlyArray<string>; readonly holders: ReadonlyArray<string> };
        const lost = (exit: Exit.Exit<Settled, CatalogError | ProfileShared>): ReadonlyArray<Affected> => {
          const state = SubscriptionRef.getUnsafe(held);
          if (Exit.isFailure(exit)) return [];
          const { ended, given } = exit.value;
          const ids = unionOf(given, [chosenIn(state, program)], ...[program, ...ended.others].map((each) => [...(closedBy.get(each) ?? [])]));
          return ids.flatMap((id) => (isDisconnected(state, id) ? [{ _tag: "AssistantEnded", principal: stdio(id), connections: true } as const] : []));
        };
        const settling = authority.change("every", lost)(commit<Settled, ProfileShared>((state) => {
          const ended = endingIn(state, ending);
          if (ended.others.length > 0 && !withOthers) return Effect.fail(new ProfileShared({ others: ended.others }));
          const given = unionOf(ended.profiles, connectedTo(state, program), ending.entries[program] ?? []);
          return Effect.succeed([{ ended, given, holders: unionOf([program], ended.others, holdersOf(state, ended.profiles)) }, endedIn(state, program, ended.profiles)] as const);
        }));
        const end = oneEnding.withPermit(Effect.uninterruptible(Effect.tap(settling, ({ ended: { profiles, others }, given, holders }) => Effect.all([dropped(holders, profiles), counted([program, ...others], given), remembered([program, ...others], given)], { discard: true }))));
        const { others: sharing } = endingIn(yield* SubscriptionRef.get(held), ending);
        const removals = [program, ...(withOthers ? sharing : [])].toSorted();
        const result = yield* removals.reduce(
          (work, each) => removalOf(each).withPermit(work),
          Effect.gen(function* () {
            const { ended } = yield* end;
            return { ended, left: yield* leaving({ ...ended, others: ended.others.filter((other) => removals.includes(other)) }) };
          }),
        );
        if (Option.isNone(yield* Effect.timeoutOption(quietOf(program), quietWithin))) yield* Effect.logWarning(`a call of ${program} still runs after its access ended`);
        return result;
      }),
    givenUp: (programs, ids) => (programs.length === 0 ? Effect.void : Effect.ignore(commit((state) => Effect.succeed([undefined, givenUpIn(state, programs, ids)] as const)))),
    trying: (id, program) =>
      removalOf(program).withPermit(
        Effect.sync((): Trial => {
          const asked = endsOf(id, program);
          const still = Effect.suspend(() => (endsOf(id, program) === asked ? Effect.void : Effect.fail(endedMeanwhile)));
          const removed = removalOf(program).withPermit(Effect.void);
          return (work, connected) =>
            Effect.tapError(
              oneConnect.withPermit(
                Effect.gen(function* () {
                  yield* still;
                  const before = yield* SubscriptionRef.get(held);
                  const closed = !isOpen(before, id);
                  let [done, saved] = [false, false];
                  const opening = Effect.suspend(() => {
                    if (done) return Effect.void;
                    if (closed) onTrial.add(id);
                    return Effect.tap(open(id, program), () => Effect.sync(() => void (done = true)));
                  });
                  const ready = oneEnding.withPermit(Effect.andThen(still, opening));
                  const kept = Effect.suspend(() =>
                    onTrial.has(id)
                      ? Effect.uninterruptible(
                          SubscriptionRef.modifyEffect(held, (state) =>
                            Effect.map(save(state), () => {
                              onTrial.delete(id);
                              connectedAgain(id);
                              saved = true;
                              return [undefined, state] as const;
                            }),
                          ),
                        )
                      : Effect.void,
                  );
                  const returned = (state: Held) => returnedTo(before, state, id, program);
                  const leavingAgain = Effect.catch(
                    commit((state) => Effect.succeed([undefined, returned(state)] as const)),
                    () => SubscriptionRef.update(held, (state) => renumbered(state, returned(state))),
                  );
                  const wayBack = Effect.flatMap(SubscriptionRef.get(held), (opened) =>
                    authority.change<void, never>("every", () => (closed ? [{ _tag: "AssistantEnded", principal: stdio(id), connections: false }] : []))(leavingAgain).pipe(
                      Effect.andThen(closed ? dropped(unionOf([program], holdersOf(opened, [id])), [id]) : Effect.void),
                    ),
                  );
                  const undone = Effect.suspend(() => (done && !saved ? oneEnding.withPermit(Effect.uninterruptible(wayBack)) : Effect.void)).pipe(Effect.andThen(Effect.sync(() => void onTrial.delete(id))));
                  return yield* Effect.onError(Effect.tap(work(ready), (result) => (connected(result) ? kept : undone)), () => undone);
                }),
              ),
              () => removed,
            );
        }),
      ),
    setGroup: (id, desktopControl) => change(id, (profile) => ({ ...profile, desktopControl })),
    used: (id, label) => Effect.flatMap(DateTime.now, (usedAt) => Effect.ignore(change(id, (profile) => ({ ...profile, ...Option.match(label, { onNone: () => ({}), onSome: (named) => ({ label: named }) }), usedAt })))),
    answered: (id) => Effect.flatMap(DateTime.now, (answeredAt) => Effect.ignore(change(id, (profile) => ({ ...profile, answeredAt })))),
    current,
    grant: (principal) => Effect.map(current(principal), ({ grant }) => grant),
    grants: (principal) => {
      const closed = closedGrant(principal);
      return SubscriptionRef.changes(held).pipe(
        Stream.map((state) => effective(state, principal, closed)),
        Stream.filter((grant): grant is Grant => grant !== undefined),
        Stream.changesWith((before, after) => before === after),
      );
    },
    access: (principal) =>
      Effect.flatMap(SubscriptionRef.get(held), (state) => (admits(state, principal) ? Effect.succeed(accessOf(grantOf(state, principal) ?? closedGrant(principal))) : Effect.fail(unknownPrincipal(principal)))),
    save: (request, inventory) => {
      const { principal } = request.grant;
      const narrowed = (): ReadonlyArray<Affected> => {
        const state = SubscriptionRef.getUnsafe(held);
        return [{ _tag: "Narrowed", principal, grant: effective(state, principal, closedGrant(principal)) ?? closedGrant(principal) }];
      };
      return gate.changing(principal)(authority.change<GrantAccess, CatalogError>("every", narrowed)(
        commit((state) => {
          if (!admits(state, principal)) return Effect.fail(unknownPrincipal(principal));
          return Effect.map(regrantOf(grantOf(state, principal) ?? closedGrant(principal), request, inventory), (next) => [accessOf(next), { ...state, grants: [...state.grants.filter((other) => !holds(other, principal)), next] }] as const);
        }),
      ));
    },
    forget: (accounts) =>
      Effect.uninterruptible(
        SubscriptionRef.modifyEffect(held, (state) => {
          const grants = state.grants.map((grant) => withoutAccounts(grant, accounts));
          if (grants.every((grant, index) => grant === state.grants[index])) return Effect.succeed([undefined, state] as const);
          const next = { ...state, grants };
          return Effect.as(save(stored(next)), [undefined, next] as const);
        }),
      ),
  };
};

export const Profiles = Context.Reference<Profiles>("ownmcp/engine/Profiles", {
  defaultValue: () => make(Effect.runSync(Effect.flatMap(Clock.currentTimeMillis, (now) => SubscriptionRef.make(numbered(initial, now)))), () => Effect.void, Context.get(Context.empty(), AuthorityGate), Context.get(Context.empty(), EventAuthority)),
});

class StoreUnread extends Data.TaggedError("StoreUnread")<{ readonly absent: boolean; readonly bytes?: Uint8Array }> {}

const loaded = (file: string, inventory: Effect.Effect<ReadonlyArray<Resource>>) =>
  Effect.tryPromise({ try: () => fs.readFile(file), catch: (cause) => new StoreUnread({ absent: isAbsent(cause) }) }).pipe(
    Effect.flatMap((bytes) => Effect.mapError(decodeStored(bytes.toString()), () => new StoreUnread({ absent: false, bytes }))),
    Effect.flatMap(({ profiles, grants = [], ...kept }) => {
      const legacy = grants.some(isLegacy);
      return Effect.gen(function* () {
        const current = yield* legacy ? inventory : Effect.succeed([]);
        const { held, dropped } = settled(
          profiles.some((profile) => profile.id === defaultProfile) ? profiles : [...initial.profiles, ...profiles],
          grants.map((grant) => (isLegacy(grant) ? migrated(grant, current) : grant)),
        );
        for (const [rows, count] of Object.entries(dropped)) if (count > 0) yield* Effect.logWarning(`Left out of the client profiles in ${file}, ${rows}: ${count}.`);
        return { held: { ...kept, ...held }, migrated: legacy, unread: false };
      });
    }),
    Effect.catchTag("StoreUnread", (unread) =>
      unread.absent
        ? Effect.succeed({ held: initial, migrated: false, unread: false })
        : Effect.as(Effect.logWarning(`The client profiles in ${file} cannot be read, so desktop control starts off for every profile. The next change first copies the file to ${copyOf(file, unread.bytes)}.`), { held: closed, migrated: false, unread: true }),
    ),
  );

const saving = (file: string, unread: boolean) => {
  let uncopied = unread;
  return (state: Numbered) =>
    Effect.gen(function* () {
      const text = yield* Effect.mapError(encodeStored(state), () => unsaved);
      const copying = uncopied ? keepCopy(file) : Effect.void;
      yield* Effect.mapError(Effect.andThen(copying, replaceFile(file, text)), ({ cause }) => fullOf("the client profiles", path.dirname(file), cause) ?? unsaved);
      uncopied = false;
    });
};

export const layerProfiles = (file: string) =>
  Layer.effectContext(
    Effect.gen(function* () {
      const { held: read, migrated, unread } = yield* loaded(file, (yield* Accounts).current);
      const held = numbered(read, yield* Clock.currentTimeMillis);
      const save = saving(file, unread);
      if (migrated) yield* Effect.catch(save(held), () => Effect.logWarning(`The migrated client grants in ${file} cannot be saved, so the next start migrates them again.`));
      const gate = makeGate();
      return Context.make(Profiles, make(yield* SubscriptionRef.make(held), save, gate, yield* EventAuthority)).pipe(Context.add(AuthorityGate, gate));
    }),
  );
