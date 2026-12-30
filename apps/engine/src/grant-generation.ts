import type { Grant, Principal } from "@ownmcp.dev/contracts/grant";
import { Context, type Effect, Equal, Schema } from "effect";
import type { Profiles } from "./profiles.ts";
import type { Registrations } from "./registrations.ts";

export const GrantGeneration = Schema.Int.pipe(Schema.brand("GrantGeneration"));

export type GrantGeneration = typeof GrantGeneration.Type;

export type CurrentGrant = { readonly grant: Grant; readonly generation: GrantGeneration | undefined };

export const keyOf = (principal: Principal): string => {
  switch (principal.entry) {
    case "desktop":
      return "desktop";
    case "stdio":
      return `stdio:${principal.profile}`;
    case "tailscale":
      return `tailscale:${principal.issuer}/${principal.clientId}`;
  }
};

export const isSame = (one: CurrentGrant, other: CurrentGrant) => one.generation !== undefined && one.generation === other.generation && Equal.equals(one.grant.principal, other.grant.principal);

export class GrantAuthority extends Context.Service<GrantAuthority, { readonly current: (principal: Principal) => Effect.Effect<CurrentGrant> }>()("ownmcp/engine/GrantAuthority") {}

export const makeGrantAuthority = (profiles: Pick<Profiles, "current">, registrations: Pick<Registrations, "current">) =>
  GrantAuthority.of({
    current: (principal): Effect.Effect<CurrentGrant> => {
      switch (principal.entry) {
        case "desktop":
        case "stdio":
          return profiles.current(principal);
        case "tailscale":
          return registrations.current(principal);
      }
    },
  });
