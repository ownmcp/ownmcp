import type { CatalogError } from "@ownmcp/contracts/errors";
import type { Grant, GrantAccess, GrantSave, Registration } from "@ownmcp/contracts/grant";
import { Context, Effect, Layer, Option } from "effect";
import type { Inventory } from "./accounts.ts";
import { AuthorityGate } from "./gate.ts";
import { accessOf, closedGrant, regrantOf, tailscale, unknownPrincipal } from "./profiles.ts";
import { type Issuer, IssuerStore, type IssuerUnavailable } from "./tailscale-route/issuer/issuer.ts";
import type { Registered, Rights } from "./tailscale-route/issuer/rows.ts";

export type RegistrationEntry = Pick<Registered, "registration" | "name" | "registeredAt" | "signedInAt" | "usedAt" | "answeredAt" | "fenced"> & Pick<Rights, "desktopControl" | "recording">;

export type Registrations = {
  readonly all: Effect.Effect<ReadonlyArray<RegistrationEntry>, CatalogError>;
  readonly find: (registration: Registration) => Effect.Effect<Option.Option<RegistrationEntry>>;
  readonly grant: (registration: Registration) => Effect.Effect<Grant>;
  readonly access: (registration: Registration) => Effect.Effect<GrantAccess, CatalogError>;
  readonly save: (registration: Registration, save: GrantSave, inventory: Effect.Effect<Inventory, CatalogError>) => Effect.Effect<GrantAccess, CatalogError>;
  readonly setDesktopControl: (registration: Registration, desktopControl: boolean) => Effect.Effect<RegistrationEntry, CatalogError>;
  readonly setRecording: (registration: Registration, recording: boolean) => Effect.Effect<RegistrationEntry, CatalogError>;
  readonly remove: (registration: Registration) => Effect.Effect<RegistrationEntry, CatalogError>;
};

const desktopControlRefused: CatalogError = { _tag: "InputInvalid", details: [{ origin: "core", text: "This version keeps desktop control off for an assistant on the private network." }], paths: ["/desktopControl"] };

const entryOf = ({ registration, name, registeredAt, signedInAt, usedAt, answeredAt, fenced, rights }: Registered): Option.Option<RegistrationEntry> =>
  Option.map(Option.fromUndefinedOr(rights), ({ desktopControl, recording }) => ({ registration, name, registeredAt, signedInAt, usedAt, answeredAt, fenced, desktopControl, recording }));

const make = (issuer: Issuer, gate: AuthorityGate): Registrations => {
  const known = <A>(registration: Registration, found: Option.Option<A>) => Option.match(found, { onNone: () => Effect.fail(unknownPrincipal(tailscale(registration))), onSome: Effect.succeed });
  const grantIn = ({ fenced, rights }: Registered) => Option.fromUndefinedOr(fenced ? undefined : rights?.grant);
  const accessIn = (held: Registered) => Option.map(grantIn(held), accessOf);
  const answered = <A>(registration: Registration, change: Effect.Effect<Option.Option<Registered>, IssuerUnavailable | CatalogError>, answerOf: (held: Registered) => Option.Option<A>) =>
    Effect.flatMap(
      Effect.mapError(change, (error) => (error._tag === "IssuerUnavailable" ? error.refusal : error)),
      (held) => known(registration, Option.flatMap(held, answerOf)),
    );
  return {
    all: Effect.mapBoth(issuer.registered, { onFailure: ({ refusal }) => refusal, onSuccess: (registered) => registered.flatMap((held) => Option.toArray(entryOf(held))) }),
    find: (registration) => Effect.sync(() => Option.flatMap(issuer.held(registration), entryOf)),
    grant: (registration) => Effect.sync(() => Option.getOrElse(Option.flatMap(issuer.held(registration), grantIn), () => closedGrant(tailscale(registration)))),
    access: (registration) => answered(registration, issuer.find(registration), accessIn),
    save: (registration, request, inventory) => gate.changing(answered(registration, issuer.regrant(registration, (saved) => regrantOf(saved, request, inventory)), accessIn)),
    setDesktopControl: (registration, desktopControl) => (desktopControl ? Effect.fail(desktopControlRefused) : answered(registration, issuer.turn(registration, { desktopControl }), entryOf)),
    setRecording: (registration, recording) => answered(registration, issuer.turn(registration, { recording }), entryOf),
    remove: (registration) => answered(registration, issuer.remove(registration), entryOf),
  };
};

const noRegistration = (registration: Registration) => Effect.fail(unknownPrincipal(tailscale(registration)));

export const Registrations = Context.Reference<Registrations>("ownmcp/engine/Registrations", {
  defaultValue: () => ({
    all: Effect.succeed([]),
    find: () => Effect.succeedNone,
    grant: (registration) => Effect.succeed(closedGrant(tailscale(registration))),
    access: noRegistration,
    save: noRegistration,
    setDesktopControl: noRegistration,
    setRecording: noRegistration,
    remove: noRegistration,
  }),
});

export const layerRegistrations = Layer.effect(Registrations)(
  Effect.gen(function* () {
    return make(yield* IssuerStore, yield* AuthorityGate);
  }),
);
