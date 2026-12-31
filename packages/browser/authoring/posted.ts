import { Duration, Effect, Option, Schedule, Schema } from "effect";
import type { BrowserFailure } from "../errors.ts";
import type { Event } from "../supervisor.ts";

export interface Posted {
  readonly see: (event: Event) => Effect.Effect<void> | undefined;
  readonly missing: () => number;
}

const Unsaid = Schema.decodeUnknownOption(Schema.Struct({ requestId: Schema.String, loaderId: Schema.optionalKey(Schema.String), request: Schema.Struct({ url: Schema.String, hasPostData: Schema.Literal(true), postData: Schema.optionalKey(Schema.String) }) }));
const Emptied = Schema.decodeUnknownOption(Schema.Struct({ requestId: Schema.String, headers: Schema.Record(Schema.String, Schema.String) }));
const Answer = Schema.decodeUnknownEffect(Schema.Struct({ postData: Schema.String, base64Encoded: Schema.optionalKey(Schema.Boolean) }));

const untilCommitted = { schedule: Schedule.spaced(Duration.millis(50)), times: 40 };

export const makePosted = (ask: (request: string, session: string | undefined) => Effect.Effect<unknown, BrowserFailure>, written: (text: string) => void): Posted => {
  let missing = 0;
  const empty = new Set<string>();
  return {
    see: (event) => {
      const onWire = event.method === "Network.requestWillBeSentExtraInfo" ? Option.getOrUndefined(Emptied(event.params)) : undefined;
      if (onWire !== undefined && Object.entries(onWire.headers).some(([name, value]) => /^content-length$/iu.test(name) && value.trim() === "0")) empty.add(onWire.requestId);
      const sent = event.method === "Network.requestWillBeSent" ? Option.getOrUndefined(Unsaid(event.params)) : undefined;
      if (sent === undefined || sent.request.postData !== undefined || !/^https?:/iu.test(sent.request.url)) return undefined;
      missing += 1;
      const isDocument = sent.requestId === sent.loaderId;
      return ask(sent.requestId, event.sessionId).pipe(
        Effect.retry({ ...untilCommitted, while: ({ _tag }) => isDocument && _tag === "Refused" && !empty.has(sent.requestId) }),
        Effect.catchIf(
          () => empty.has(sent.requestId),
          () => Effect.succeed({ postData: "" }),
        ),
        Effect.flatMap(Answer),
        Effect.map(({ postData, base64Encoded = false }) => {
          written(base64Encoded ? Buffer.from(postData, "base64").toString() : postData);
          missing -= 1;
        }),
        Effect.ignore,
      );
    },
    missing: () => missing,
  };
};
