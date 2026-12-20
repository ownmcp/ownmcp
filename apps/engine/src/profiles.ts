import fs from "node:fs/promises";
import path from "node:path";
import { type ClientProfile as Profile, ClientProfile } from "@ownmcp/actions/registry";
import type { CatalogError } from "@ownmcp/contracts/errors";
import { defaultProfile } from "@ownmcp/contracts/profile";
import { type Entry, Grant, type Principal as GrantPrincipal } from "@ownmcp/contracts/grant";
import { idOf, type Resource } from "@ownmcp/core/grant";
import { Context, Data, DateTime, Effect, Layer, Option, Schema, Stream, SubscriptionRef } from "effect";
import { Accounts } from "./admission.ts";
import { AuthorityGate, makeGate } from "./gate.ts";

export type Profiles = {
  readonly all: Effect.Effect<readonly Profile[]>;
  readonly find: (id: string) => Effect.Effect<Option.Option<Profile>>;
  readonly changes: (id: string) => Stream.Stream<Profile>;
  readonly setGroup: (id: string, desktopControl: boolean) => Effect.Effect<Profile, CatalogError>;
  readonly used: (id: string, label: Option.Option<string>) => Effect.Effect<void>;
  readonly grant: (principal: GrantPrincipal) => Effect.Effect<Grant>;
  readonly grants: (principal: GrantPrincipal) => Stream.Stream<Grant>;
  readonly setGrant: (grant: Grant) => Effect.Effect<Grant, CatalogError>;
};

type Held = { readonly profiles: readonly Profile[]; readonly grants: readonly Grant[] };

export const stdio = (profile: string): GrantPrincipal => ({ entry: "stdio", profile });

export const closedGrant = (principal: GrantPrincipal): Grant => ({ principal, selection: { kind: "namedAccounts" }, newTools: "level", known: [], entries: [] });

export const freshGrant = (principal: GrantPrincipal): Grant => ({ principal, selection: { kind: "allAccounts", defaultLevel: "readWrite" }, newTools: "level", known: [], entries: [] });

const keyOf = (principal: GrantPrincipal) => (principal.entry === "desktop" ? "desktop" : `stdio:${principal.profile}`);

const holds = (grant: Grant, principal: GrantPrincipal) => keyOf(grant.principal) === keyOf(principal);

const settled = (profiles: readonly Profile[], grants: readonly Grant[]): Held => ({
  profiles,
  grants: [
    ...profiles.map((profile) => grants.find((grant) => holds(grant, stdio(profile.id))) ?? closedGrant(stdio(profile.id))),
    ...grants.filter((grant) => grant.principal.entry === "desktop").slice(0, 1),
  ],
});

const initial = settled([{ id: defaultProfile, desktopControl: true }], [freshGrant(stdio(defaultProfile))]);

const closed = settled([{ id: defaultProfile, desktopControl: false }], []);

const Legacy = Schema.Struct({
  principal: Grant.fields.principal,
  selection: Grant.fields.selection,
  tools: Schema.Union([Schema.Struct({ kind: Schema.Literal("all") }), Schema.Struct({ kind: Schema.Literals(["allExcept", "named"]), names: Schema.Array(Schema.String) })]),
  entries: Grant.fields.entries,
});

type Legacy = typeof Legacy.Type;

const storedOf = <S extends Schema.Top>(grant: S) => Schema.fromJsonString(Schema.Struct({ profiles: Schema.Array(ClientProfile), grants: Schema.optionalKey(Schema.Array(grant)) }));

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

const unknownProfile = (id: string): CatalogError => ({ _tag: "InputInvalid", details: [{ origin: "core", text: "No client profile has this name on this device." }, { origin: "caller", text: id }] });

const unsaved: CatalogError = { _tag: "OutcomeUnknown" };

export type Caller = { readonly _tag: "Owner" } | { readonly _tag: "Profile"; readonly profile: string };

export class Principal extends Context.Service<Principal, Caller>()("ownmcp/engine/Principal") {}

export const owner: Caller = { _tag: "Owner" };

export const actingAs = (profile: string): Caller => ({ _tag: "Profile", profile });

const make = (held: SubscriptionRef.SubscriptionRef<Held>, save: (state: Held) => Effect.Effect<void, unknown>, gate: AuthorityGate): Profiles => {
  const find = (id: string) => Effect.map(SubscriptionRef.get(held), ({ profiles }) => Option.fromNullishOr(profiles.find((profile) => profile.id === id)));
  const grantOf = (state: Held, principal: GrantPrincipal) => state.grants.find((grant) => holds(grant, principal));
  const admits = (state: Held, principal: GrantPrincipal) => principal.entry === "desktop" || state.profiles.some((profile) => profile.id === principal.profile);
  const commit = <A>(id: string, update: (state: Held) => readonly [A, Held] | undefined) =>
    SubscriptionRef.modifyEffect(held, (state) => {
      const updated = update(state);
      if (updated === undefined) return Effect.fail(unknownProfile(id));
      return Effect.as(Effect.mapError(save(updated[1]), () => unsaved), updated);
    });
  const change = (id: string, update: (profile: Profile) => Profile) =>
    commit(id, (state) => {
      const current = state.profiles.find((profile) => profile.id === id);
      if (current === undefined) return undefined;
      const next = update(current);
      return [next, { ...state, profiles: state.profiles.map((profile) => (profile.id === id ? next : profile)) }];
    });
  return {
    all: Effect.map(SubscriptionRef.get(held), ({ profiles }) => profiles),
    find,
    changes: (id) =>
      SubscriptionRef.changes(held).pipe(
        Stream.map(({ profiles }) => profiles.find((profile) => profile.id === id)),
        Stream.filter((profile): profile is Profile => profile !== undefined),
        Stream.changesWith((before, after) => before.desktopControl === after.desktopControl),
      ),
    setGroup: (id, desktopControl) => change(id, (profile) => ({ ...profile, desktopControl })),
    used: (id, label) => Effect.flatMap(DateTime.now, (usedAt) => Effect.ignore(change(id, (profile) => ({ ...profile, ...Option.match(label, { onNone: () => ({}), onSome: (named) => ({ label: named }) }), usedAt })))),
    grant: (principal) => Effect.map(SubscriptionRef.get(held), (state) => grantOf(state, principal) ?? closedGrant(principal)),
    grants: (principal) =>
      SubscriptionRef.changes(held).pipe(
        Stream.map((state) => grantOf(state, principal)),
        Stream.filter((grant): grant is Grant => grant !== undefined),
        Stream.changesWith((before, after) => before === after),
      ),
    setGrant: (grant) =>
      gate.changing(
        commit(grant.principal.entry === "desktop" ? "desktop" : grant.principal.profile, (state) =>
          admits(state, grant.principal) ? [grant, { ...state, grants: [...state.grants.filter((held) => !holds(held, grant.principal)), grant] }] : undefined,
        ),
      ),
  };
};

export const Profiles = Context.Reference<Profiles>("ownmcp/engine/Profiles", {
  defaultValue: () => make(Effect.runSync(SubscriptionRef.make(initial)), () => Effect.void, Context.get(Context.empty(), AuthorityGate)),
});

class StoreUnread extends Data.TaggedError("StoreUnread")<{ readonly absent: boolean }> {}

const absent = (cause: unknown) => cause instanceof Error && "code" in cause && cause.code === "ENOENT";

const loaded = (file: string, inventory: Effect.Effect<ReadonlyArray<Resource>>) =>
  Effect.tryPromise({ try: () => fs.readFile(file, "utf8"), catch: (cause) => new StoreUnread({ absent: absent(cause) }) }).pipe(
    Effect.flatMap((text) => Effect.mapError(decodeStored(text), () => new StoreUnread({ absent: false }))),
    Effect.flatMap(({ profiles, grants = [] }) => {
      const legacy = grants.some(isLegacy);
      return Effect.map(legacy ? inventory : Effect.succeed([]), (current) => ({
        held: settled(
          profiles.some((profile) => profile.id === defaultProfile) ? profiles : [...initial.profiles, ...profiles],
          grants.map((grant) => (isLegacy(grant) ? migrated(grant, current) : grant)),
        ),
        migrated: legacy,
      }));
    }),
    Effect.catchTag("StoreUnread", (unread) =>
      unread.absent
        ? Effect.succeed({ held: initial, migrated: false })
        : Effect.as(Effect.logWarning(`The client profiles in ${file} cannot be read, so desktop control starts off for every profile.`), { held: closed, migrated: false }),
    ),
  );

const saved = (file: string) => (state: Held) =>
  Effect.flatMap(encodeStored(state), (text) =>
    Effect.tryPromise(async () => {
      const staged = `${file}.${process.pid}.tmp`;
      await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
      await fs.writeFile(staged, text, { mode: 0o600 });
      await fs.rename(staged, file);
    }),
  );

export const layerProfiles = (file: string) =>
  Layer.effectContext(
    Effect.gen(function* () {
      const { held, migrated } = yield* loaded(file, (yield* Accounts).current);
      if (migrated) yield* Effect.catch(saved(file)(held), () => Effect.logWarning(`The migrated client grants in ${file} cannot be saved, so the next start migrates them again.`));
      const gate = makeGate();
      return Context.make(Profiles, make(yield* SubscriptionRef.make(held), saved(file), gate)).pipe(Context.add(AuthorityGate, gate));
    }),
  );
