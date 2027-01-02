import { Option, Schema } from "effect";

const Stored = Schema.Struct({ digest: Schema.String, account: Schema.String, intentId: Schema.String, attempt: Schema.optionalKey(Schema.String), state: Schema.Literals(["first", "open", "refused"]), at: Schema.Number });

export type Stored = typeof Stored.Type;

const key = "ownmcp.writes";

const lifetime = 30 * 24 * 60 * 60 * 1000;

const most = 100;

const listed = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(Schema.Unknown)));

const readable = Schema.decodeUnknownOption(Stored);

const lasting = (writes: ReadonlyArray<Stored>) => writes.filter(({ at }) => at > Date.now() - lifetime).slice(-most);

const read = (): string | null => {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
};

export const loadSubmissions = (): ReadonlyArray<Stored> => lasting(Option.getOrElse(listed(read() ?? ""), () => []).flatMap((write) => Option.toArray(readable(write))));

export const saveSubmissions = (writes: ReadonlyArray<Stored>) => {
  const kept = lasting(writes);
  try {
    if (kept.length === 0) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(kept));
  } catch {
    return;
  }
};
