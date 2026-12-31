import { Schema } from "effect";
import { Unconfirmed } from "./grant.ts";

export const DataClass = Schema.Literals(["browser", "mirror", "capture"]);

export type DataClass = typeof DataClass.Type;

export const DataDeletionRequest = Schema.Struct({ account: Schema.String.check(Schema.isMaxCodePoints(12)), classes: Schema.NonEmptyArray(DataClass).check(Schema.isUnique()) });

export type DataDeletionRequest = typeof DataDeletionRequest.Type;

export const HeldCause = Schema.Literals(["locked", "inUse", "fileError", "unknownClass", "rotationOpen"]);

export type HeldCause = typeof HeldCause.Type;

const Count = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }));

const OtherFiles = Schema.Literals(["none", "some", "unknown"]);

export const ClassResult = Schema.Union([
  Schema.Struct({ name: Schema.String, result: Schema.Literal("erased"), emptied: Schema.optionalKey(Schema.String), folder: Schema.optionalKey(Schema.String) }),
  Schema.Struct({ name: Schema.String, result: Schema.Literal("retained"), folder: Schema.optionalKey(Schema.String), files: Schema.optionalKey(Count), others: Schema.optionalKey(OtherFiles) }),
  Schema.Struct({ name: Schema.String, result: Schema.Literal("held"), cause: HeldCause }),
]);

export type ClassResult = typeof ClassResult.Type;

export const DataDeletion = Schema.Struct({ account: Schema.String, state: Schema.Literals(["disconnected", "deleting", "erased"]), classes: Schema.Array(ClassResult), ...Unconfirmed });

export type DataDeletion = typeof DataDeletion.Type;

const inFolder = { folder: Schema.String, files: Count, bytes: Count };

export const FilesHeld = Schema.Union([
  Schema.Struct({ held: Schema.Literal("folder"), ...inFolder }),
  Schema.Struct({ held: Schema.Literal("file"), name: Schema.String, ...inFolder }),
]);

export type FilesHeld = typeof FilesHeld.Type;

export const FilesChoice = Schema.Literals(["delete", "keep"]);

export type FilesChoice = typeof FilesChoice.Type;

export const AccountFilesRequest = Schema.Struct({ account: DataDeletionRequest.fields.account });

export type AccountFilesRequest = typeof AccountFilesRequest.Type;

export const AccountFiles = Schema.Struct({ account: Schema.String, ...inFolder, others: OtherFiles, choice: Schema.NullOr(FilesChoice), deletion: Schema.NullOr(FilesHeld) });

export type AccountFiles = typeof AccountFiles.Type;

export const FolderOpened = Schema.Struct({ result: Schema.Literals(["opened", "unreachable", "failed"]) });

export type FolderOpened = typeof FolderOpened.Type;

export const AccountDeletionRequest = Schema.Struct({ account: DataDeletionRequest.fields.account, files: FilesChoice });

export type AccountDeletionRequest = typeof AccountDeletionRequest.Type;

export const AccountDeletion = Schema.Struct({ ...DataDeletion.fields, files: Schema.NullOr(FilesHeld), kept: Schema.Boolean });

export type AccountDeletion = typeof AccountDeletion.Type;
