import { type Captures, CaptureRefused } from "@ownmcp.dev/mirror/capture";
import { Effect, Layer } from "effect";
import { RecordingStore, type StoredRecordings } from "./author.ts";
import { isStorageFull, Mirror, storeLockedBy } from "./daemon.ts";

const refused = (error: unknown) => {
  if (isStorageFull(error)) return new CaptureRefused({ cause: "diskFull" });
  const closed = storeLockedBy(error);
  if (closed._tag === "StoreLocked") return new CaptureRefused({ cause: "locked" });
  return new CaptureRefused({ cause: closed._tag === "StoreRefused" && closed.reason === "key_missing" ? "keyMissing" : "unreadable" });
};

export const layerRecordingStore = Layer.effect(RecordingStore)(
  Effect.map(Mirror, ({ ensure }): StoredRecordings => {
    const within = <A, E, R>(use: (captures: Captures) => Effect.Effect<A, E, R>) => Effect.flatMap(Effect.mapError(ensure, refused), ({ captures }) => use(captures));
    return {
      begin: (owner, start) => within(({ begin }) => begin(owner, start)),
      marksOf: (owner) => within(({ marksOf }) => marksOf(owner)),
      openIn: (owner, id, opening) => within(({ openIn }) => openIn(owner, id, opening)),
      mask: (owner, id, masking) => within(({ mask }) => mask(owner, id, masking)),
      step: (owner, id, seen) => within(({ step }) => step(owner, id, seen)),
      asked: (owner, id, page) => within(({ asked }) => asked(owner, id, page)),
      end: (owner, id, ending) => within(({ end }) => end(owner, id, ending)),
    };
  }),
);
