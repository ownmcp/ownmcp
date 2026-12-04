import { action, group } from "@ownmcp/actions/registry";
import { CatalogError } from "@ownmcp/contracts/errors";
import { Schema } from "effect";

export const notesCount = action("notes count", {
  description: "Counts the notes, only the archived ones when asked.",
  effect: "read",
  payload: Schema.Struct({ archived: Schema.optionalKey(Schema.Boolean) }),
  success: Schema.Struct({ count: Schema.NumberFromString, archived: Schema.Boolean }),
  error: CatalogError,
});

export const notesAdd = action("notes add", {
  description: "Adds a note for a time and returns its number.",
  effect: "write",
  payload: Schema.Struct({ text: Schema.String, at: Schema.DateTimeUtcFromString, pinned: Schema.optionalKey(Schema.Boolean) }),
  success: Schema.Struct({ number: Schema.NumberFromString, at: Schema.DateTimeUtcFromString, pinned: Schema.Boolean }),
  error: CatalogError,
});

export const notes = group(notesCount, notesAdd);
