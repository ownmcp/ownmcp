import { Duration, Effect, Option, Schedule, Schema } from "effect";
import type { BrowserFailure } from "../errors.ts";
import type { Event } from "../supervisor.ts";

export type Keeps = (body: Uint8Array | "tooLarge") => void;

export interface Posted {
  readonly see: (event: Event, keeps?: Keeps) => Effect.Effect<void> | undefined;
  readonly missing: () => number;
}

export interface PostedOptions {
  readonly ask: (request: string, session: string | undefined) => Effect.Effect<unknown, BrowserFailure>;
  readonly sessionOf: (frame: string) => string | undefined;
  readonly learn: (text: string) => Effect.Effect<void>;
  readonly document: () => string;
}

const Unsaid = Schema.decodeUnknownOption(
  Schema.Struct({
    requestId: Schema.String,
    loaderId: Schema.optionalKey(Schema.String),
    frameId: Schema.optionalKey(Schema.String),
    request: Schema.Struct({ url: Schema.String, hasPostData: Schema.Literal(true), postData: Schema.optionalKey(Schema.String) }),
  }),
);
const Emptied = Schema.decodeUnknownOption(Schema.Struct({ requestId: Schema.String, headers: Schema.Record(Schema.String, Schema.String) }));
const Named = Schema.decodeUnknownOption(Schema.Struct({ requestId: Schema.String }));
const Redirected = Schema.decodeUnknownOption(Schema.Struct({ requestId: Schema.String, redirectResponse: Schema.Struct({}), request: Schema.Struct({ hasPostData: Schema.optionalKey(Schema.Literal(false)) }) }));
const Unshown = Schema.decodeUnknownOption(Schema.Struct({ response: Schema.Struct({ opcode: Schema.Literal(2), payloadData: Schema.Literal("") }) }));
const Answer = Schema.decodeUnknownEffect(Schema.Struct({ postData: Schema.String, base64Encoded: Schema.optionalKey(Schema.Boolean) }));

const isAbsent = ({ _tag }: { readonly _tag: string }) => _tag === "Refused" || _tag === "NoAnswer";

const untilCommitted = Schedule.spaced(Duration.millis(50));

const shortest = 8;

export const searchedAtMost = 64 * 1024;

const learnable = (body: string) =>
  body
    .split(/[\0-\u{8}\v\f\u{e}-\u{1f}\u{7f}\u{fffd}]+/u)
    .filter(({ length }) => length >= shortest)
    .join("\n");

export const makePosted = ({ ask, sessionOf, learn, document }: PostedOptions): Posted => {
  const missing = new Set<{ readonly request?: string; readonly document: string }>();
  const [empty, failed, redirected] = [new Set<string>(), new Set<string>(), new Set<string>()];

  const reads = (event: Event, keeps: Keeps): Effect.Effect<void> | undefined => {
    const sent = Option.getOrUndefined(Unsaid(event.params));
    if (sent === undefined || sent.request.postData !== undefined || !/^https?:/iu.test(sent.request.url)) return undefined;
    const { requestId: request, loaderId, frameId } = sent;
    const body = { request, document: document() };
    missing.add(body);
    let isLast = loaderId !== request;
    const asked = Effect.suspend(() => {
      isLast ||= empty.has(request) || failed.has(request) || redirected.has(request);
      return Effect.catchIf(ask(request, event.sessionId), isAbsent, (refused) => {
        const own = frameId === undefined ? undefined : sessionOf(frameId);
        return own === undefined || own === event.sessionId ? Effect.fail(refused) : ask(request, own);
      });
    });
    return asked.pipe(
      Effect.retry({ schedule: untilCommitted, while: (failure) => isAbsent(failure) && !isLast }),
      Effect.flatMap(Answer),
      Effect.flatMap(({ postData, base64Encoded = false }) => {
        const bytes = Buffer.from(postData, base64Encoded ? "base64" : "utf8");
        keeps(bytes);
        const text = learnable(base64Encoded ? bytes.toString() : postData);
        return text.length > searchedAtMost ? Effect.void : Effect.andThen(learn(text), Effect.sync(() => void missing.delete(body)));
      }),
      Effect.catchTag("AnswerTooLarge", () => Effect.sync(() => keeps("tooLarge"))),
      Effect.ignore,
    );
  };

  return {
    see: (event, keeps = () => {}) => {
      switch (event.method) {
        case "Network.requestWillBeSentExtraInfo": {
          const onWire = Option.getOrUndefined(Emptied(event.params));
          if (onWire !== undefined && Object.entries(onWire.headers).some(([name, value]) => /^content-length$/iu.test(name) && value.trim() === "0")) empty.add(onWire.requestId);
          return undefined;
        }
        case "Network.loadingFailed":
          Option.map(Named(event.params), ({ requestId }) => failed.add(requestId));
          return undefined;
        case "Network.webSocketFrameSent":
          if (Option.isSome(Unshown(event.params))) missing.add({ document: document() });
          return undefined;
        case "Network.requestWillBeSent":
          Option.map(Redirected(event.params), ({ requestId }) => redirected.add(requestId));
          return reads(event, keeps);
        default:
          return undefined;
      }
    },
    missing: () => [...missing].filter(({ request, document: of }) => [of, request].includes(document()) && (request === undefined || !empty.has(request))).length,
  };
};
