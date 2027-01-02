import { Effect, Schema } from "effect";
import { RunningConnect } from "./connect.ts";
import { ProfileId } from "./profile.ts";

export const Level = Schema.Literals(["none", "read", "readWrite"]);

export type Level = typeof Level.Type;

const absent = Schema.optionalKey(Schema.Never);

export const Registration = Schema.Struct({
  issuer: Schema.String.check(Schema.isPattern(/^https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.ts\.net(?::[1-9][0-9]{0,4})?$/u)),
  clientId: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{22}$/u)),
});

export type Registration = typeof Registration.Type;

export const NamedRegistration = Schema.Struct({ ...Registration.fields, name: Schema.String });

export type NamedRegistration = typeof NamedRegistration.Type;

export const LocalPrincipal = Schema.Union([Schema.Struct({ entry: Schema.Literal("stdio"), profile: ProfileId }), Schema.Struct({ entry: Schema.Literal("desktop"), profile: absent })]);

export type LocalPrincipal = typeof LocalPrincipal.Type;

export const Principal = Schema.Union([...LocalPrincipal.members, Schema.Struct({ entry: Schema.Literal("tailscale"), ...Registration.fields, profile: absent })]);

export type Principal = typeof Principal.Type;

export const Unconfirmed = { unconfirmed: Schema.optionalKey(Schema.NonEmptyArray(Principal)) };

const Names = Schema.Array(Schema.String);

const held = { integration: Schema.String, level: Level, exceptions: Names };

export const Entry = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("account").pipe(Schema.withDecodingDefaultKey(Effect.succeed("account" as const))), account: Schema.String, ...held }),
  Schema.Struct({ kind: Schema.Literal("connection"), connection: Schema.String, ...held }),
]);

export type Entry = typeof Entry.Type;

export const Grant = Schema.Struct({
  principal: Principal,
  selection: Schema.Union([Schema.Struct({ kind: Schema.Literal("allAccounts"), defaultLevel: Level }), Schema.Struct({ kind: Schema.Literal("namedAccounts") })]),
  newTools: Schema.Literals(["level", "off"]),
  known: Names,
  entries: Schema.Array(Entry),
});

export type Grant = typeof Grant.Type;

const AccountResource = Schema.Struct({ kind: Schema.Literal("account"), account: Schema.String, integration: Schema.String });

export const Resource = Schema.Union([AccountResource, Schema.Struct({ kind: Schema.Literal("connection"), connection: Schema.String, integration: Schema.String })]);

export type Resource = typeof Resource.Type;

export const GrantRevision = Schema.String;

export const GrantEdit = Schema.Struct({ accepted: Schema.Array(Schema.Struct({ resource: Resource, names: Names })), removed: Schema.Array(AccountResource) });

export type GrantEdit = typeof GrantEdit.Type;

export const GrantSave = Schema.Struct({ grant: Grant, expectedRevision: GrantRevision, edit: GrantEdit });

export type GrantSave = typeof GrantSave.Type;

export const GrantAccess = Schema.Struct({ grant: Grant, revision: GrantRevision });

export type GrantAccess = typeof GrantAccess.Type;

export const GrantSaved = Schema.Struct({ ...GrantAccess.fields, ...Unconfirmed });

export type GrantSaved = typeof GrantSaved.Type;

export const AccountState = Schema.Literals(["active", "paused", "checkpoint", "signedOut", "disconnected", "deleting", "unsupported"]);

export type AccountState = typeof AccountState.Type;

export const AccountChange = Schema.Struct({ account: Schema.String, state: AccountState });

export type AccountChange = typeof AccountChange.Type;

export const AccountEnd = Schema.Struct({ ...AccountChange.fields, ...Unconfirmed });

export type AccountEnd = typeof AccountEnd.Type;

export const AccountList = Schema.Struct({
  accounts: Schema.Array(Schema.Struct({ selector: Schema.String, label: Schema.String, integration: Schema.String, executionPlacement: Schema.String, state: AccountState, integrationInstalled: Schema.Boolean })),
  attempts: Schema.optionalKey(Schema.NonEmptyArray(RunningConnect)),
});

export type AccountList = typeof AccountList.Type;

export const IntegrationActionsRequest = Schema.Struct({ integration: Schema.String });

export type IntegrationActionsRequest = typeof IntegrationActionsRequest.Type;

const EntityKind = Schema.Struct({ id: Schema.String, label: Schema.optionalKey(Schema.String) });

export const IntegrationAction = Schema.Struct({
  name: Schema.String,
  effect: Schema.Literals(["read", "write"]),
  origins: Schema.Array(Schema.String),
  group: Schema.optionalKey(Schema.String),
  entities: Schema.Array(EntityKind),
});

export type IntegrationAction = typeof IntegrationAction.Type;

const site = { integration: Schema.String, label: Schema.String, logo: Schema.String };

const Auth = Schema.Literals(["browserSession", "anonymous", "steps"]);

export const IntegrationList = Schema.Struct({ integrations: Schema.Array(Schema.Struct({ ...site, auth: Auth, newerVersion: Schema.optionalKey(Schema.String), switchedOff: Schema.optionalKey(Schema.Literal(true)) })) });

export type IntegrationList = typeof IntegrationList.Type;

export const RegistryShown = Schema.Struct({
  checkedAt: Schema.optionalKey(Schema.DateTimeUtcFromString),
  failure: Schema.optionalKey(Schema.Literals(["offline", "gone", "expired", "refused", "clock", "storage", "unanswered", "invalid", "newerRegistry"])),
  integrations: Schema.Array(
    Schema.Struct({
      integration: Schema.String,
      label: Schema.String,
      version: Schema.optionalKey(Schema.String),
      needsNewerApp: Schema.Boolean,
      switchedOff: Schema.Boolean,
      logo: Schema.optionalKey(Schema.String),
      auth: Schema.optionalKey(Auth),
    }),
  ),
});

export type RegistryShown = typeof RegistryShown.Type;

export const IntegrationActions = Schema.Struct({ ...site, actions: Schema.Array(IntegrationAction) });

export type IntegrationActions = typeof IntegrationActions.Type;
