import type { Principal as GrantPrincipal } from "@ownmcp/contracts/grant";
import { region } from "@ownmcp/core/dispatcher";
import { type Authorities, type Fenced, grantDenied, type GrantDenied, owner, type Principal, profileOf } from "@ownmcp/core/grant";
import { Effect, Result } from "effect";
import { inventory } from "./accounts.ts";
import { Accounts, PlatformTools } from "./admission.ts";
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
    default:
      caller satisfies never;
      return Result.fail(grantDenied);
  }
};

const grantHolder = (acting: Granted): GrantPrincipal => (acting._tag === "desktop" ? { entry: "desktop" } : stdio(acting.profile));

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

export const connectionFor = (caller: Caller): Effect.Effect<Connection> => (caller._tag === "Profile" ? Profiles.use(({ connectionOf }) => connectionOf(caller.profile)) : Effect.succeed(owned));

export const fencedFor = (caller: Caller) => fencedOver(caller, present);

export const fencedOverKnown = (caller: Caller) => fencedOver(caller, everKnown);
