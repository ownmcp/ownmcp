import type { Principal as GrantPrincipal } from "@ownmcp/contracts/grant";
import type { LookupFailure } from "@ownmcp/core/attempt";
import { region } from "@ownmcp/core/dispatcher";
import { type Authorities, type CurrentTool, type Fenced, grantDenied, type GrantDenied, idOf, managesAccount, owner, type Principal, profileOf, registrationOf, scopeOf } from "@ownmcp/core/grant";
import { Effect, Result } from "effect";
import { inventory } from "./accounts.ts";
import { Accounts, PlatformTools, type Written, WrittenTools } from "./admission.ts";
import { AuthorityGate } from "./gate.ts";
import { type Caller, type Connection, Profiles, stdio } from "./profiles.ts";

type Granted = Exclude<Principal, { readonly _tag: "owner" }>;

export const principalFor = (caller: Caller): Result.Result<Principal, GrantDenied> => {
  switch (caller._tag) {
    case "Owner":
      return Result.succeed(owner);
    case "Profile":
      return profileOf(caller.profile);
    case "Desktop":
      return Result.succeed({ _tag: "desktop" });
    case "Registration":
      return registrationOf(caller);
    default:
      caller satisfies never;
      return Result.fail(grantDenied);
  }
};

const grantHolder = (acting: Granted): GrantPrincipal => {
  switch (acting._tag) {
    case "desktop":
      return { entry: "desktop" };
    case "profile":
      return stdio(acting.profile);
    case "registration":
      return { entry: "tailscale", issuer: acting.issuer, clientId: acting.clientId };
  }
};

const refused: Fenced = () => Effect.fail(grantDenied);

type Held = Pick<Authorities, "accounts" | "tools">;

const present = Effect.gen(function* () {
  return { accounts: yield* (yield* Accounts).current, tools: yield* (yield* PlatformTools).current } satisfies Held;
});

const everKnown = Effect.catch(
  Effect.map(inventory, ({ resources, absent, tools }): Held => ({ accounts: [...resources, ...absent], tools })),
  () => present,
);

const fencedOver = (caller: Caller, over: Effect.Effect<Held, never, Accounts | PlatformTools>) =>
  Effect.gen(function* () {
    const principal = principalFor(caller);
    if (Result.isFailure(principal)) return refused;
    const gate = yield* AuthorityGate;
    const profiles = yield* Profiles;
    const held = Effect.provideContext(over, yield* Effect.context<Accounts | PlatformTools>());
    const acting = principal.success;
    const read: Effect.Effect<Authorities> =
      acting._tag === "owner"
        ? Effect.map(held, (current) => ({ ...current, principal: acting }))
        : Effect.map(Effect.all({ grant: profiles.grant(grantHolder(acting)), current: held }), ({ grant, current }) => ({ ...current, principal: acting, grant }));
    return region(gate.holding, read);
  });

const owned: Connection = { open: () => true, during: () => (work) => work };

const closed: Connection = { open: () => false, during: (refused) => () => Effect.fail(refused) };

export const connectionFor = (caller: Caller): Effect.Effect<Connection> => {
  switch (caller._tag) {
    case "Owner":
    case "Desktop":
      return Effect.succeed(owned);
    case "Profile":
      return Profiles.use(({ connectionOf }) => connectionOf(caller.profile));
    case "Registration":
      return Effect.succeed(closed);
    default:
      caller satisfies never;
      return Effect.succeed(closed);
  }
};

export const fencedFor = (caller: Caller) => fencedOver(caller, present);

export const fencedOverKnown = (caller: Caller) => fencedOver(caller, everKnown);

const storeLocked: LookupFailure = { _tag: "StoreLocked" };

const writable = (current: Authorities) => current.accounts.map(idOf).filter((account) => !("grant" in current) || managesAccount(current.grant, current.accounts, account));

const withWritten = ({ accounts }: Held, written: ReadonlyArray<Written>): Held => ({
  accounts,
  tools: written.flatMap(({ account, tool }) => accounts.flatMap((resource): ReadonlyArray<CurrentTool> => (idOf(resource) === account ? [{ name: tool, effect: "write", integration: resource.integration }] : []))),
});

const writtenBy = (caller: Caller) =>
  Effect.gen(function* () {
    const principal = principalFor(caller);
    if (Result.isFailure(principal)) return [];
    const known = yield* fencedOverKnown(caller);
    const accounts = yield* known((current) => Effect.succeed(writable(current))).pipe(Effect.catchTag("Expired", () => Effect.fail(storeLocked)));
    return accounts.length === 0 ? [] : yield* (yield* WrittenTools)(scopeOf(principal.success), accounts);
  });

export const readingWrites = <A>(caller: Caller, read: (fenced: Fenced) => Effect.Effect<A, GrantDenied | LookupFailure>) =>
  Effect.gen(function* () {
    return yield* Effect.catchTag(read(yield* fencedOverKnown(caller)), "GrantDenied", (denied) =>
      Effect.gen(function* () {
        const written = yield* writtenBy(caller);
        if (written.length === 0) return yield* Effect.fail(denied);
        return yield* read(yield* fencedOver(caller, Effect.map(everKnown, (held) => withWritten(held, written))));
      }),
    );
  });
