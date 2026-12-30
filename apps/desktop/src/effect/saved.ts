import { Option, Schema } from "effect";

export const Intent = Schema.Struct({ id: Schema.String, unread: Schema.Boolean, state: Schema.Literals(["sending", "unconfirmed"]) });

export type Intent = typeof Intent.Type;

export const SavedView = Schema.Struct({
  location: Schema.String,
  sidebar: Schema.Boolean,
  apps: Schema.Record(Schema.String, Schema.Boolean),
  width: Schema.optional(Schema.Number),
  intents: Schema.Array(Intent),
  seen: Schema.optional(Schema.Array(Schema.String)),
});

export type SavedView = typeof SavedView.Type;

const key = "ownmcp.view";

const initial: SavedView = { location: "/accounts", sidebar: true, apps: {}, intents: [] };

const decode = Schema.decodeUnknownOption(Schema.fromJsonString(SavedView));

const read = (): string | null => {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
};

export const loadSaved = (): SavedView => Option.getOrElse(decode(read() ?? ""), () => initial);

export const save = (patch: Partial<SavedView>) => {
  try {
    localStorage.setItem(key, JSON.stringify({ ...loadSaved(), ...patch }));
  } catch {
    return;
  }
};
