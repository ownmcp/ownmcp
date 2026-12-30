import { action, group } from "@ownmcp.dev/actions/registry";
import { CatalogError } from "@ownmcp.dev/contracts/errors";
import { Schema } from "effect";

const Note = {
  text: Schema.String,
  at: Schema.DateTimeUtcFromString,
  pinned: Schema.optionalKey(Schema.Boolean),
  details: Schema.optionalKey(Schema.NullOr(Schema.Struct({ source: Schema.String }))),
  labels: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
};

export const notesCount = action("notes count", {
  description: "Counts the notes, only the archived ones when asked.",
  effect: "read",
  mcp: "desktopControl",
  payload: Schema.Struct({ archived: Schema.optionalKey(Schema.Boolean) }),
  success: Schema.Struct({ count: Schema.NumberFromString, archived: Schema.optionalKey(Schema.Boolean) }),
  error: CatalogError,
});

export const notesAdd = action("notes add", {
  description: "Adds a note for a time and returns it with its number.",
  effect: "write",
  mcp: "desktopControl",
  payload: Schema.Struct(Note),
  success: Schema.Struct({ number: Schema.NumberFromString.check(Schema.isInt()), ...Note }),
  error: CatalogError,
});

export const notes = group(notesCount, notesAdd);
