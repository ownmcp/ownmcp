import { action, group } from "@ownmcp/actions/registry";
import { CatalogError } from "@ownmcp/contracts/errors";
import { Grant, Principal } from "@ownmcp/contracts/grant";
import { Effect, Schema } from "effect";
import { engineCaller } from "$lib/shell.ts";

const Account = Schema.Struct({ kind: Schema.Literal("account"), account: Schema.String, integration: Schema.String });

export const Access = Schema.Struct({ grant: Grant, revision: Schema.String });

export type Access = typeof Access.Type;

export const SavePayload = Schema.Struct({
  grant: Grant,
  expectedRevision: Schema.String,
  edit: Schema.Struct({ accepted: Schema.Array(Schema.Struct({ resource: Account, names: Schema.Array(Schema.String) })), removed: Schema.Array(Account) }),
});

export const Listed = Schema.Struct({ selector: Schema.String, label: Schema.String, integration: Schema.String, state: Schema.Literals(["active", "paused", "signedOut"]) });

export type Listed = typeof Listed.Type;

const Accounts = Schema.Struct({ accounts: Schema.Array(Listed) });

export const Offered = Schema.Struct({
  name: Schema.String,
  effect: Schema.Literals(["read", "write"]),
  origins: Schema.Array(Schema.String),
  group: Schema.optionalKey(Schema.String),
  entities: Schema.Array(Schema.Struct({ id: Schema.String, label: Schema.optionalKey(Schema.String) })),
});

export type Offered = typeof Offered.Type;

export const Offering = Schema.Struct({ integration: Schema.String, label: Schema.String, logo: Schema.String, actions: Schema.Array(Offered) });

export type Offering = typeof Offering.Type;

const clientAccess = action("client access", {
  description: "Returns the saved grant of one client profile with its revision.",
  effect: "read",
  audience: "owner",
  mcp: "none",
  payload: Schema.Struct({ principal: Principal }),
  success: Access,
  error: CatalogError,
});

const clientGrant = action("client grant", {
  description: "Replaces the grant of one client profile against the revision it was read at, and returns the saved grant with its new revision.",
  effect: "write",
  audience: "owner",
  mcp: "none",
  payload: SavePayload,
  success: Access,
  error: CatalogError,
});

const accountList = action("account list", {
  description: "Lists the accounts of this device with their selector, label, integration and state, signed-out accounts included.",
  effect: "read",
  audience: "owner",
  mcp: "desktopControl",
  payload: Schema.Struct({}),
  success: Accounts,
  error: CatalogError,
});

const integrationActions = action("integration actions", {
  description: "Lists every action of one integration with its effect, origins, group and touched entity kinds, also the actions a grant hides.",
  effect: "read",
  audience: "owner",
  mcp: "none",
  payload: Schema.Struct({ integration: Schema.String }),
  success: Offering,
  error: CatalogError,
});

const pending = group(clientAccess, clientGrant, accountList, integrationActions);

const outside: CatalogError = { _tag: "OutcomeUnknown" };

const call = <S extends Schema.Top & { readonly DecodingServices: never }>(success: S, name: string, input: unknown) =>
  Effect.scoped(Effect.flatMap(engineCaller(pending), (caller) => Effect.flatMap(caller(name, input), (value) => Effect.mapError(Schema.decodeUnknownEffect(Schema.toType(success))(value), () => outside))));

export const readAccess = (profile: string) => call(Access, "client access", { principal: { entry: "stdio", profile } });

export const saveGrant = (payload: typeof SavePayload.Type) => call(Access, "client grant", payload);

export const listAccounts = Effect.map(call(Accounts, "account list", {}), ({ accounts }) => accounts);

export const readOffering = (integration: string) => call(Offering, "integration actions", { integration });
