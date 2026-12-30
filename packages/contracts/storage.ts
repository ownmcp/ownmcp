import { Schema } from "effect";
import { StoreName } from "./errors.ts";
import { LimitRow } from "./settings.ts";
import { orUnlisted } from "./unlisted.ts";

const Count = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }));

export const UnknownBytes = Schema.Struct({ unknown: Schema.Literals(["unreadable", "notReported", "storeClosed", "engineStopped"]) });

export const Bytes = Schema.Union([Count, UnknownBytes]);

export type Bytes = typeof Bytes.Type;

export const DestinationId = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{22}$/u)).annotate({ identifier: "DestinationId" });

export const SelectionId = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{22}$/u)).annotate({ identifier: "SelectionId" });

export const StorageCategory = Schema.Literals(["database", "wal", "shm", "journal", "migrationCopy", "stagedGeneration", "selector", "temporary", "tombstone", "unattributed", "profile", "staging", "media", "kept", "capture"]);

export type StorageCategory = typeof StorageCategory.Type;

export const CategoryBytes = Schema.Struct({ category: orUnlisted(StorageCategory), files: Count, apparent: Bytes, allocated: Bytes, payload: Bytes, reusable: Bytes });

export const DestinationBytes = Schema.Struct({ id: DestinationId, available: Bytes, quota: Bytes, apparent: Bytes, allocated: Bytes, categories: Schema.Array(CategoryBytes) });

export const ReclaimSelection = Schema.Struct({ id: SelectionId, destination: DestinationId, apparent: Bytes, releases: Bytes, exclusive: Schema.Literals(["known", "unknown"]) });

export const ShareBytes = Schema.Struct({ apparent: Bytes, allocated: Bytes });

export const AccountBytes = Schema.Struct({ selector: Schema.String, ...ShareBytes.fields });

export const StorageShown = Schema.Struct({
  destinations: Schema.Array(DestinationBytes),
  selections: Schema.Array(ReclaimSelection),
  accounts: Schema.Array(AccountBytes),
  other: ShareBytes,
});

export type StorageShown = typeof StorageShown.Type;

export const StorageReclaim = Schema.Struct({ selections: Schema.Array(SelectionId).check(Schema.isMinLength(1)) });

export type StorageReclaim = typeof StorageReclaim.Type;

export const ReclaimReceipt = Schema.Struct({
  completed: Schema.Array(SelectionId),
  remaining: Schema.Array(SelectionId),
  skipped: Schema.Array(Schema.Struct({ id: SelectionId, reason: Schema.Literals(["Leased", "Unverifiable", "Replaced", "Unknown"]) })),
  capacity: Schema.Struct({ destination: Schema.NullOr(DestinationId), available: Bytes }),
});

export type ReclaimReceipt = typeof ReclaimReceipt.Type;

export const StorageRenew = Schema.Struct({ store: Schema.optionalKey(StoreName) });

export type StorageRenew = typeof StorageRenew.Type;

export const StoreContent = Schema.Literals(["sent_record", "used_limits", "site_waits", "repeat_guard", "stored_answers", "own_limits", "working_times", "earlier_settings", "sign_ins", "account_states", "assistant_sign_ins", "assistant_rights"]);

export type StoreContent = typeof StoreContent.Type;

export const LostState = Schema.Literals(["missing", "key_missing", "key_malformed", "unreadable"]);

export type LostState = typeof LostState.Type;

export const StoreState = Schema.Literals(["ready", "locked", ...LostState.literals, "unknown"]);

export type StoreState = typeof StoreState.Type;

export const CheckedStore = Schema.Struct({ store: orUnlisted(StoreName), state: StoreState, reason: Schema.NullOr(Schema.Literals(["storage_full", "newer_version"])), restartFirst: Schema.Boolean, canRenew: Schema.Boolean, renewedAt: Schema.NullOr(Schema.DateTimeUtcFromString) });

export type CheckedStore = typeof CheckedStore.Type;

export const StorageChecked = Schema.Struct({ stores: Schema.Array(CheckedStore) });

export type StorageChecked = typeof StorageChecked.Type;

export const MissingStore = Schema.Struct({ store: orUnlisted(StoreName), state: LostState, file: Schema.String, restartFirst: Schema.Boolean, canRenew: Schema.Boolean, lost: Schema.Array(orUnlisted(StoreContent)) });

export type MissingStore = typeof MissingStore.Type;

export const UsedLimit = Schema.Struct({ account: Schema.String, integration: Schema.String, key: Schema.Literals(["class", "day"]), name: Schema.NullOr(Schema.String), label: LimitRow.fields.label, window: LimitRow.fields.window, until: Schema.DateTimeUtcFromString });

export type UsedLimit = typeof UsedLimit.Type;

export const StorageRenewal = Schema.Struct({ renewed: Schema.NullOr(orUnlisted(StoreName)), missing: Schema.Array(MissingStore), usedLimits: Schema.Array(UsedLimit) });

export type StorageRenewal = typeof StorageRenewal.Type;
