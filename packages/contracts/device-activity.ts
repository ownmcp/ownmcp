import { Schema } from "effect";
import { DataDeletion, FilesChoice } from "./account-data.ts";
import { StoreName } from "./errors.ts";
import { AccountState, NamedRegistration, Principal, Registration } from "./grant.ts";
import { RouteState } from "./tailscale.ts";
import { orUnlisted, Unlisted } from "./unlisted.ts";

export const faceHeader = "ownmcp-face";

export const Face = Schema.Literals(["interface", "command"]);

export type Face = typeof Face.Type;

export const AttemptedBy = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("owner"), face: Schema.NullOr(orUnlisted(Face)) }),
  Schema.Struct({ kind: Schema.Literal("assistant"), profile: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("registration"), ...Registration.fields }),
]);

export type AttemptedBy = typeof AttemptedBy.Type;

const attemptFields = { id: Schema.String, at: Schema.DateTimeUtcFromString, by: AttemptedBy };

const Observed = Schema.Struct({ kind: Schema.Literal("observed"), value: Schema.Boolean });

const Failed = Schema.Struct({ kind: Schema.Literal("failed"), error: Schema.String });

const Unknown = Schema.Struct({ kind: Schema.Literal("unknown") });

export const SettingOutcome = Schema.Union([Observed, Schema.Struct({ kind: Schema.Literal("refused") }), Unknown]);

export type SettingOutcome = typeof SettingOutcome.Type;

export const SettingAttempt = Schema.Struct({
  ...attemptFields,
  action: Schema.Literal("settings set"),
  target: orUnlisted(Schema.Literals(["autostart", "updates"])),
  wanted: Schema.Boolean,
  outcome: SettingOutcome,
});

const ended = <S extends Schema.Top>(end: S) => Schema.Union([end, Failed, Unknown]);

const switchAttempt = <const Action extends string>(action: Action) =>
  Schema.Struct({ ...attemptFields, action: Schema.Literal(action), target: Schema.String, registration: Schema.optionalKey(Schema.Literal(true)), wanted: Schema.Boolean, outcome: ended(Observed) });

export const GroupAttempt = switchAttempt("client group");

export const RecordingAttempt = switchAttempt("client recording");

export const GrantAttempt = Schema.Struct({ ...attemptFields, action: Schema.Literal("client grant"), target: Principal, outcome: ended(Schema.Struct({ kind: Schema.Literal("saved") })) });

const returned = { kind: Schema.Literal("returned") };

const Managed = Schema.Struct({ ...returned, state: Schema.Literal("client_managed"), reason: Schema.Literals(["existing_file", "missing_directory", "no_qualified_operation", "shared_file", "replacement", "extension"]) });

const stateOf = <const States extends ReadonlyArray<string>>(states: States) => Schema.Union([Schema.Struct({ ...returned, state: Schema.Literals(states) }), Managed]);

export const ConnectAttempt = Schema.Struct({
  ...attemptFields,
  action: Schema.Literal("client connect"),
  target: Schema.String,
  profile: Schema.String,
  outcome: ended(stateOf(["applied", "already_registered", "already_configured", "not_supported", "unresolved"])),
});

export const UndoAttempt = Schema.Struct({ ...attemptFields, action: Schema.Literal("client undo"), target: Schema.String, outcome: ended(stateOf(["removed", "already_absent", "unresolved", "entry_left"])) });

const accountAttempt = <const Action extends string>(action: Action) =>
  Schema.Struct({ ...attemptFields, action: Schema.Literal(action), target: Schema.String, outcome: ended(Schema.Struct({ ...returned, state: AccountState })) });

export const PauseAttempt = accountAttempt("account pause");

export const ResumeAttempt = accountAttempt("account resume");

export const DisconnectAttempt = accountAttempt("account disconnect");

export const LabelAttempt = accountAttempt("account label");

export const AccountConnectAttempt = Schema.Struct({
  ...attemptFields,
  action: Schema.Literal("account connect"),
  target: Schema.Union([Schema.Struct({ integration: Schema.String }), Schema.Struct({ account: Schema.String }), Schema.Struct({ attempt: Schema.String })]),
  outcome: ended(Schema.Struct({ ...returned, state: Schema.Literals(["opening", "waiting", "step", "checking", "connected", "cancelled", "expired", "refused"]) })),
});

const deletionOutcome = ended(Schema.Struct({ ...returned, state: DataDeletion.fields.state, held: Schema.Array(Schema.String) }));

export const DeletionAttempt = Schema.Struct({ ...attemptFields, action: Schema.Literal("account delete-data"), target: Schema.String, asked: Schema.Array(Schema.String), outcome: deletionOutcome });

export const AccountDeletionAttempt = Schema.Struct({ ...attemptFields, action: Schema.Literal("account delete"), target: Schema.String, files: FilesChoice, outcome: deletionOutcome });

export const CaptureDeletionAttempt = Schema.Struct({
  ...attemptFields,
  action: Schema.Literal("capture delete"),
  target: Schema.NullOr(Schema.String),
  outcome: ended(Schema.Struct({ ...returned, state: Schema.Literals(["erased", "held"]) })),
});

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

export const ReclaimAttempt = Schema.Struct({
  ...attemptFields,
  action: Schema.Literal("storage reclaim"),
  target: Schema.Null,
  asked: Count,
  outcome: ended(Schema.Struct({ ...returned, completed: Count, remaining: Count, skipped: Count })),
});

export const RenewalAttempt = Schema.Struct({ ...attemptFields, action: Schema.Literal("storage renew"), target: orUnlisted(StoreName), outcome: ended(Schema.Struct({ kind: Schema.Literal("renewed") })) });

export const RemovalAttempt = Schema.Struct({
  ...attemptFields,
  action: Schema.Literal("client remove"),
  target: Schema.Struct({ clientId: Registration.fields.clientId, name: Schema.optionalKey(Schema.String) }),
  outcome: ended(Schema.Struct({ kind: Schema.Literal("removed") })),
});

export const RouteAttempt = Schema.Struct({
  ...attemptFields,
  action: Schema.Literal("tailscale route"),
  target: Schema.Literal("private_network"),
  wanted: Schema.Boolean,
  outcome: ended(Schema.Struct({ ...returned, state: RouteState })),
});

export const ArrivalAttempt = Schema.Struct({
  ...attemptFields,
  action: Schema.Literal("first sign-in"),
  target: Schema.Struct({ clientId: Registration.fields.clientId, name: Schema.String }),
  outcome: Schema.Struct({ kind: Schema.Literal("signed_in") }),
});

export const UnlistedAttempt = Schema.Struct({ ...attemptFields, action: Unlisted });

export type UnlistedAttempt = typeof UnlistedAttempt.Type;

export type SettingAttempt = typeof SettingAttempt.Type;

export const ListedAttempt = Schema.Union([SettingAttempt, GroupAttempt, RecordingAttempt, GrantAttempt, ConnectAttempt, UndoAttempt, PauseAttempt, ResumeAttempt, DisconnectAttempt, LabelAttempt, AccountConnectAttempt, DeletionAttempt, AccountDeletionAttempt, CaptureDeletionAttempt, ReclaimAttempt, RenewalAttempt, RemovalAttempt, RouteAttempt, ArrivalAttempt]);

export type ListedAttempt = typeof ListedAttempt.Type;

export const DeviceAttempt = Schema.Union([...ListedAttempt.members, UnlistedAttempt]);

export type DeviceAttempt = typeof DeviceAttempt.Type;

export const isListedAttempt = (attempt: DeviceAttempt): attempt is ListedAttempt => "outcome" in attempt;

export const DeviceAttempts = Schema.Struct({ attempts: Schema.Array(DeviceAttempt) });

export type DeviceAttempts = typeof DeviceAttempts.Type;

export const DeviceAttemptsShown = Schema.Struct({ ...DeviceAttempts.fields, registrations: Schema.optionalKey(Schema.Array(NamedRegistration)) });
