import type { IncomingMessage, ServerResponse } from "node:http";
import { Sse } from "effect/encoding";
import type { Entry, Feed, FeedEvent } from "./feed.ts";
import type { AccountId } from "./state.ts";

const encoder = new TextEncoder();

export const streamEvent = "change";

const block = (event: FeedEvent) => encoder.encode(Sse.encoder.write({ _tag: "Event", id: String(event.number), event: streamEvent, data: JSON.stringify(event) }));

export const openStream = (feed: Feed, account: AccountId, entry: Extract<Entry, { readonly _tag: "Open" }>, request: IncomingMessage, response: ServerResponse) => {
  response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
  response.flushHeaders();
  let written = Promise.resolve();
  const line = feed.open("events", 200, {
    heartbeat: encoder.encode(": heartbeat\n\n"),
    write: (bytes) => {
      written = new Promise((resolve) => void response.write(bytes, () => resolve()));
    },
    cut: () => void written.then(() => request.socket.destroySoon()),
  });
  response.on("close", () => line.ended());
  response.on("error", () => line.ended());
  feed.follow(line, account, entry, block);
};
