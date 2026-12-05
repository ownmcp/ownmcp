import fs from "node:fs/promises";
import path from "node:path";
import { type ClientProfile as Profile, ClientProfile } from "@ownmcp/actions/registry";
import type { CatalogError } from "@ownmcp/contracts/errors";
import { defaultProfile } from "@ownmcp/contracts/profile";
import { Context, Data, DateTime, Effect, Layer, Option, Schema, Stream, SubscriptionRef } from "effect";

export type Profiles = {
  readonly all: Effect.Effect<readonly Profile[]>;
  readonly find: (id: string) => Effect.Effect<Option.Option<Profile>>;
  readonly changes: (id: string) => Stream.Stream<Profile>;
  readonly setGroup: (id: string, desktopControl: boolean) => Effect.Effect<Profile, CatalogError>;
  readonly used: (id: string, label: Option.Option<string>) => Effect.Effect<void>;
};

const initial: readonly Profile[] = [{ id: defaultProfile, desktopControl: true }];

const Stored = Schema.fromJsonString(Schema.Struct({ profiles: Schema.Array(ClientProfile) }));

const decodeStored = Schema.decodeUnknownEffect(Stored);

const encodeStored = Schema.encodeEffect(Stored);

const unknownProfile = (id: string): CatalogError => ({ _tag: "InputInvalid", details: [{ origin: "core", text: "No client profile has this name on this device." }, { origin: "caller", text: id }] });

const unsaved: CatalogError = { _tag: "OutcomeUnknown" };

const closed: readonly Profile[] = [{ id: defaultProfile, desktopControl: false }];

export const Principal = Context.Reference<Option.Option<string>>("ownmcp/engine/Principal", { defaultValue: () => Option.none() });

const make = (held: SubscriptionRef.SubscriptionRef<readonly Profile[]>, save: (profiles: readonly Profile[]) => Effect.Effect<void, unknown>): Profiles => {
  const find = (id: string) => Effect.map(SubscriptionRef.get(held), (profiles) => Option.fromNullishOr(profiles.find((profile) => profile.id === id)));
  const replaced = (profiles: readonly Profile[], next: Profile) => profiles.map((profile) => (profile.id === next.id ? next : profile));
  const change = (id: string, update: (profile: Profile) => Profile) =>
    SubscriptionRef.modifyEffect(held, (profiles) => {
      const current = profiles.find((profile) => profile.id === id);
      if (current === undefined) return Effect.fail(unknownProfile(id));
      const updated = update(current);
      const next = replaced(profiles, updated);
      return Effect.as(Effect.mapError(save(next), () => unsaved), [updated, next] as const);
    });
  return {
    all: SubscriptionRef.get(held),
    find,
    changes: (id) =>
      SubscriptionRef.changes(held).pipe(
        Stream.map((profiles) => profiles.find((profile) => profile.id === id)),
        Stream.filter((profile): profile is Profile => profile !== undefined),
        Stream.changesWith((before, after) => before.desktopControl === after.desktopControl),
      ),
    setGroup: (id, desktopControl) => change(id, (profile) => ({ ...profile, desktopControl })),
    used: (id, label) => Effect.flatMap(DateTime.now, (usedAt) => Effect.ignore(change(id, (profile) => ({ ...profile, ...Option.match(label, { onNone: () => ({}), onSome: (named) => ({ label: named }) }), usedAt })))),
  };
};

export const Profiles = Context.Reference<Profiles>("ownmcp/engine/Profiles", {
  defaultValue: () => make(Effect.runSync(SubscriptionRef.make(initial)), () => Effect.void),
});

class StoreUnread extends Data.TaggedError("StoreUnread")<{ readonly absent: boolean }> {}

const absent = (cause: unknown) => cause instanceof Error && "code" in cause && cause.code === "ENOENT";

const loaded = (file: string) =>
  Effect.tryPromise({ try: () => fs.readFile(file, "utf8"), catch: (cause) => new StoreUnread({ absent: absent(cause) }) }).pipe(
    Effect.flatMap((text) => Effect.mapError(decodeStored(text), () => new StoreUnread({ absent: false }))),
    Effect.map(({ profiles }) => (profiles.some((profile) => profile.id === defaultProfile) ? profiles : [...initial, ...profiles])),
    Effect.catchTag("StoreUnread", (unread) =>
      unread.absent ? Effect.succeed(initial) : Effect.as(Effect.logWarning(`The client profiles in ${file} cannot be read, so desktop control starts off for every profile.`), closed),
    ),
  );

const saved = (file: string) => (profiles: readonly Profile[]) =>
  Effect.flatMap(encodeStored({ profiles }), (text) =>
    Effect.tryPromise(async () => {
      const staged = `${file}.${process.pid}.tmp`;
      await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
      await fs.writeFile(staged, text, { mode: 0o600 });
      await fs.rename(staged, file);
    }),
  );

export const layerProfiles = (file: string) => Layer.effect(Profiles)(Effect.map(Effect.flatMap(loaded(file), SubscriptionRef.make), (held) => make(held, saved(file))));
