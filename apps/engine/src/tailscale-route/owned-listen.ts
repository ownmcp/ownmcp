import { noticeIn, type Updates } from "@ownmcp.dev/front/leaving";
import { type Effect, Schema } from "effect";

const Fields = Schema.Record(Schema.String, Schema.Json);

const decodeMessage = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.StructWithRest(Schema.Struct({ params: Schema.StructWithRest(Schema.Struct({ _meta: Fields }), [Fields]) }), [Fields])));

const frameEnd = "\n\n";

const dataMark = "data: ";

export const ownedUpdates = (subscription: string, updates: Updates, run: (work: Effect.Effect<void>) => unknown) => {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let held = "";

  const named = (message: string) => {
    const { params, ...rest } = decodeMessage(message);
    return JSON.stringify({ ...rest, params: { ...params, _meta: { ...params._meta, "io.modelcontextprotocol/subscriptionId": subscription } } });
  };

  const passed = (frame: string) => {
    const message = frame.slice(dataMark.length);
    const notice = frame.startsWith(dataMark) ? noticeIn(message) : undefined;
    if (notice?._tag === "Acknowledged") run(updates.acknowledged);
    if (notice?._tag !== "Updated" || !updates.owns(notice.uri)) return [frame];
    return updates.taken(notice.uri) === undefined ? [] : [`${dataMark}${named(message)}`];
  };

  return new TransformStream<Uint8Array, Uint8Array>({
    transform: (chunk, controller) => {
      const frames = (held + decoder.decode(chunk, { stream: true })).split(frameEnd);
      held = frames.pop() ?? "";
      const text = frames
        .flatMap(passed)
        .map((frame) => `${frame}${frameEnd}`)
        .join("");
      if (text !== "") controller.enqueue(encoder.encode(text));
    },
    flush: (controller) => {
      if (held !== "") controller.enqueue(encoder.encode(held));
    },
  });
};
