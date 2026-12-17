import { region } from "@ownmcp/core/dispatcher";
import { type Authorities, type Fenced, grantDenied, type GrantDenied, owner, type Principal, profileOf } from "@ownmcp/core/grant";
import { Effect, Result } from "effect";
import { Accounts, PlatformTools } from "./admission.ts";
import { AuthorityGate } from "./gate.ts";
import { type Caller, Profiles, stdio } from "./profiles.ts";

type Acting = Extract<Principal, { readonly _tag: "owner" | "profile" }>;

export const principalFor = (caller: Caller): Result.Result<Acting, GrantDenied> => {
  switch (caller._tag) {
    case "Owner":
      return Result.succeed(owner);
    case "Profile":
      return caller.profile === "local" ? Result.succeed(owner) : profileOf(caller.profile);
    default:
      caller satisfies never;
      return Result.fail(grantDenied);
  }
};

const refused: Fenced = () => Effect.fail(grantDenied);

export const fencedFor = (caller: Caller) =>
  Effect.gen(function* () {
    const principal = principalFor(caller);
    if (Result.isFailure(principal)) return refused;
    const gate = yield* AuthorityGate;
    const profiles = yield* Profiles;
    const held = Effect.all({ accounts: (yield* Accounts).current, tools: (yield* PlatformTools).current });
    const acting = principal.success;
    const read: Effect.Effect<Authorities> =
      acting._tag === "owner"
        ? Effect.map(held, (current) => ({ ...current, principal: acting }))
        : Effect.map(Effect.all({ grant: profiles.grant(stdio(acting.profile)), current: held }), ({ grant, current }) => ({ ...current, principal: acting, grant }));
    return region(gate.holding, read);
  });
