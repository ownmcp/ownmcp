import type { Switched } from "@ownmcp.dev/actions/registry";
import type { CatalogError } from "@ownmcp.dev/contracts/errors";
import type { Grant, GrantAccess, GrantSave, NamedRegistration, Registration } from "@ownmcp.dev/contracts/grant";
import { Context, Effect, Layer, Option, type Scope, Stream } from "effect";
import type { Inventory } from "./accounts.ts";
import { arrivalOf } from "./arrival.ts";
import { DeviceActivity } from "./device-activity.ts";
import { EventAuthority } from "./events/authority.ts";
import { AuthorityGate } from "./gate.ts";
import type { CurrentGrant } from "./grant-generation.ts";
import { accessOf, closedConnection, closedGrant, type Connection, regrantOf, tailscale, unknownPrincipal } from "./profiles.ts";
import { ShellControl } from "./supervised.ts";
import { type Issuer, IssuerStore, type IssuerUnavailable } from "./tailscale-route/issuer/issuer.ts";
import type { Registered, Rights } from "./tailscale-route/issuer/rows.ts";
import { during, idleTurn, type Turn } from "./turn.ts";

export type RegistrationEntry = Pick<Registered, "registration" | "name" | "registeredAt" | "signedInAt" | "endsAt" | "usedAt" | "answeredAt" | "fenced"> & Pick<Rights, "desktopControl" | "recording">;

export type Registrations = {
  readonly all: Effect.Effect<ReadonlyArray<RegistrationEntry>, CatalogError>;
  readonly named: Effect.Effect<{ readonly registrations?: ReadonlyArray<NamedRegistration> }>;
  readonly find: (registration: Registration) => Effect.Effect<Option.Option<RegistrationEntry>>;
  readonly switches: (registration: Registration) => Stream.Stream<Pick<Rights, Switched>>;
  readonly connectionOf: (registration: Registration) => Effect.Effect<Connection>;
  readonly note: (registration: Registration, event: "used" | "answered") => Effect.Effect<void>;
  readonly current: (registration: Registration) => Effect.Effect<CurrentGrant>;
  readonly grant: (registration: Registration) => Effect.Effect<Grant>;
  readonly grants: (registration: Registration) => Stream.Stream<Grant>;
  readonly access: (registration: Registration) => Effect.Effect<GrantAccess, CatalogError>;
  readonly save: (registration: Registration, save: GrantSave, inventory: Effect.Effect<Inventory, CatalogError>) => Effect.Effect<GrantAccess, CatalogError>;
  readonly setDesktopControl: (registration: Registration, desktopControl: boolean) => Effect.Effect<RegistrationEntry, CatalogError>;
  readonly setRecording: (registration: Registration, recording: boolean) => Effect.Effect<RegistrationEntry, CatalogError>;
  readonly remove: (registration: Registration) => Effect.Effect<RegistrationEntry, CatalogError>;
};

const desktopControlRefused: CatalogError = { _tag: "InputInvalid", details: [{ origin: "core", text: "This version keeps desktop control off for an assistant on the private network." }], paths: ["/desktopControl"] };

const entryOf = ({ registration, name, registeredAt, signedInAt, endsAt, usedAt, answeredAt, fenced, rights }: Registered): Option.Option<RegistrationEntry> =>
  Option.map(Option.fromUndefinedOr(rights), ({ desktopControl, recording }) => ({ registration, name, registeredAt, signedInAt, endsAt, usedAt, answeredAt, fenced, desktopControl, recording }));

const unheld = (registration: Registration): CurrentGrant => ({ grant: closedGrant(tailscale(registration)), generation: undefined });

const make = (issuer: Issuer, gate: AuthorityGate, authority: EventAuthority): Effect.Effect<Registrations, never, Scope.Scope> => {
  const known = <A>(registration: Registration, found: Option.Option<A>) => Option.match(found, { onNone: () => Effect.fail(unknownPrincipal(tailscale(registration))), onSome: Effect.succeed });
  const grantIn = ({ fenced, rights }: Registered) => Option.fromUndefinedOr(fenced ? undefined : rights?.grant);
  const grantOf = (registration: Registration, held: Option.Option<Registered>) => Option.getOrElse(Option.flatMap(held, grantIn), () => closedGrant(tailscale(registration)));
  const currentIn = (held: Registered) => (held.family === undefined ? Option.none() : Option.map(grantIn(held), (grant): CurrentGrant => ({ grant, generation: held.grantGeneration })));
  const turns = new Map<string, Turn>();
  const turnOf = ({ clientId }: Registration) => {
    const turn = turns.get(clientId) ?? idleTurn();
    turns.set(clientId, turn);
    return turn;
  };
  const accessIn = (held: Registered) => Option.map(grantIn(held), accessOf);
  const answered = <A>(registration: Registration, change: Effect.Effect<Option.Option<Registered>, IssuerUnavailable | CatalogError>, answerOf: (held: Registered) => Option.Option<A>) =>
    Effect.flatMap(
      Effect.mapError(change, (error) => (error._tag === "IssuerUnavailable" ? error.refusal : error)),
      (held) => known(registration, Option.flatMap(held, answerOf)),
    );
  const registrations: Registrations = {
    all: Effect.mapBoth(issuer.registered, { onFailure: ({ refusal }) => refusal, onSuccess: (registered) => registered.flatMap((held) => Option.toArray(entryOf(held))) }),
    named: Effect.map(issuer.names, Option.match({ onNone: () => ({}), onSome: (registrations) => ({ registrations }) })),
    find: (registration) => Effect.sync(() => Option.flatMap(issuer.held(registration), entryOf)),
    switches: (registration) =>
      Stream.map(issuer.changes(registration), (held) => {
        const { desktopControl, recording } = Option.getOrUndefined(Option.flatMap(held, entryOf)) ?? { desktopControl: false, recording: false };
        const isOpen = Option.exists(held, ({ fenced }) => !fenced);
        return { desktopControl: isOpen && desktopControl, recording: isOpen && recording };
      }).pipe(Stream.changesWith((before, after) => before.desktopControl === after.desktopControl && before.recording === after.recording)),
    connectionOf: (registration) =>
      Effect.sync((): Connection => {
        const turn = turnOf(registration);
        const open = () => turns.get(registration.clientId) === turn && Option.isSome(Option.flatMap(issuer.held(registration), grantIn));
        return { open, during: (refused) => during(turn, open, refused) };
      }),
    note: (registration, event) => Effect.ignore(issuer.note(registration, event)),
    current: (registration) => Effect.sync(() => Option.getOrElse(Option.flatMap(issuer.held(registration), currentIn), () => unheld(registration))),
    grant: (registration) => Effect.sync(() => grantOf(registration, issuer.held(registration))),
    grants: (registration) => Stream.map(issuer.changes(registration), (held) => grantOf(registration, held)).pipe(Stream.changes),
    access: (registration) => answered(registration, issuer.find(registration), accessIn),
    save: (registration, request, inventory) => gate.changing(tailscale(registration))(
        authority.change<GrantAccess, CatalogError>([], () => [{ _tag: "Narrowed", principal: tailscale(registration), grant: grantOf(registration, issuer.held(registration)) }])(
          answered(registration, issuer.regrant(registration, (saved) => regrantOf(saved, request, inventory)), accessIn),
        ),
      ),
    setDesktopControl: (registration, desktopControl) => (desktopControl ? Effect.fail(desktopControlRefused) : answered(registration, issuer.turn(registration, { desktopControl }), entryOf)),
    setRecording: (registration, recording) => answered(registration, issuer.turn(registration, { recording }), entryOf),
    remove: (registration) =>
      authority.change<RegistrationEntry, CatalogError>([], () => (Option.isSome(Option.flatMap(issuer.held(registration), entryOf)) ? [] : [{ _tag: "AssistantEnded", principal: tailscale(registration), connections: true }]))(
        answered(registration, issuer.remove(registration), entryOf),
      ),
  };
  return Effect.as(issuer.onEnd(({ registration, ended }) => Effect.sync(() => void (ended === "registration" && turns.delete(registration.clientId)))), registrations);
};

const noRegistration = (registration: Registration) => Effect.fail(unknownPrincipal(tailscale(registration)));

export const Registrations = Context.Reference<Registrations>("ownmcp/engine/Registrations", {
  defaultValue: () => ({
    all: Effect.succeed([]),
    named: Effect.succeed({ registrations: [] }),
    find: () => Effect.succeedNone,
    switches: () => Stream.make({ desktopControl: false, recording: false }),
    connectionOf: () => Effect.succeed(closedConnection),
    note: () => Effect.void,
    current: (registration) => Effect.succeed(unheld(registration)),
    grant: (registration) => Effect.succeed(closedGrant(tailscale(registration))),
    grants: (registration) => Stream.make(closedGrant(tailscale(registration))),
    access: noRegistration,
    save: noRegistration,
    setDesktopControl: noRegistration,
    setRecording: noRegistration,
    remove: noRegistration,
  }),
});

export const layerRegistrations = Layer.effect(Registrations)(
  Effect.gen(function* () {
    return yield* make(yield* IssuerStore, yield* AuthorityGate, yield* EventAuthority);
  }),
);

export const layerArrivals = Layer.effectDiscard(
  Effect.gen(function* () {
    const issuer = yield* IssuerStore;
    const { noted } = yield* DeviceActivity;
    const { arrived } = yield* ShellControl;
    const lifetime = yield* Effect.scope;
    yield* issuer.onArrival(({ name, ...registration }) =>
      Effect.gen(function* () {
        yield* Effect.forkIn(noted({ kind: "registration", ...registration }, { action: "first sign-in", target: { clientId: registration.clientId, name }, outcome: { kind: "signed_in" } }), lifetime, { uninterruptible: true });
        yield* Effect.forkIn(Effect.ignore(arrived(arrivalOf({ ...registration, name }))), lifetime);
      }),
    );
  }),
);
