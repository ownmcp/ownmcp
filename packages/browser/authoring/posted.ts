import { Duration, Effect, Option, Schedule, Schema } from "effect";
import type { BrowserFailure } from "../errors.ts";
import type { Event } from "../supervisor.ts";

export interface Posted {
  readonly see: (event: Event) => Effect.Effect<void> | undefined;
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
    request: Schema.Struct({ url: Schema.String, hasPostData: Schema.Literal(true), postData: Schema.optionalKey(Schema.String), headers: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)) }),
  }),
);
const Emptied = Schema.decodeUnknownOption(Schema.Struct({ requestId: Schema.String, headers: Schema.Record(Schema.String, Schema.String) }));
const Named = Schema.decodeUnknownOption(Schema.Struct({ requestId: Schema.String }));
const Answered = Schema.decodeUnknownOption(Schema.Struct({ requestId: Schema.String, frameId: Schema.String, type: Schema.Literal("Document"), response: Schema.Struct({ url: Schema.String, status: Schema.Number }) }));
const Downloaded = Schema.decodeUnknownOption(Schema.Struct({ frameId: Schema.String, url: Schema.String }));
const Navigated = Schema.decodeUnknownOption(Schema.Struct({ frame: Schema.Struct({ id: Schema.String }) }));
const Redirected = Schema.decodeUnknownOption(Schema.Struct({ requestId: Schema.String, redirectResponse: Schema.Struct({}), request: Schema.Struct({ hasPostData: Schema.optionalKey(Schema.Literal(false)) }) }));
const Unshown = Schema.decodeUnknownOption(Schema.Struct({ response: Schema.Struct({ opcode: Schema.Literal(2), payloadData: Schema.Literal("") }) }));
const Answer = Schema.decodeUnknownEffect(Schema.Struct({ postData: Schema.String, base64Encoded: Schema.optionalKey(Schema.Boolean) }));

const isUpload = (headers: Readonly<Record<string, string>> = {}) => Object.entries(headers).some(([name, value]) => /^content-type$/iu.test(name) && /^multipart\/form-data\b/iu.test(value));

const isWithoutDocument = (status: number) => status === 204 || status === 205;

const withoutFragment = (url: string) => url.replace(/#.*$/su, "");

const isAbsent = ({ _tag }: { readonly _tag: string }) => _tag === "Refused" || _tag === "NoAnswer";

const untilCommitted = Schedule.spaced(Duration.millis(50));

const shortest = 8;

const learntAtEachEnd = 128 * 1024;

const learnable = (body: string) => {
  const text = body
    .split(/[\0-\u{8}\v\f\u{e}-\u{1f}\u{7f}\u{fffd}]+/u)
    .filter(({ length }) => length >= shortest)
    .join("\n");
  return text.length <= 2 * learntAtEachEnd ? text : `${text.slice(0, learntAtEachEnd)}\n${text.slice(-learntAtEachEnd)}`;
};

export const makePosted = ({ ask, sessionOf, learn, document }: PostedOptions): Posted => {
  const missing = new Set<{ readonly request?: string; readonly document: string; isForgivable?: boolean }>();
  const [empty, undisplayed, failed, redirected] = [new Set<string>(), new Set<string>(), new Set<string>(), new Set<string>()];
  const answers = new Map<string, { readonly request: string; readonly url: string }>();

  const reads = (event: Event): Effect.Effect<void> | undefined => {
    const sent = Option.getOrUndefined(Unsaid(event.params));
    if (sent === undefined || sent.request.postData !== undefined || !/^https?:/iu.test(sent.request.url)) return undefined;
    const { requestId: request, loaderId, frameId } = sent;
    const body = { request, document: document(), isForgivable: false };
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
      Effect.flatMap(({ postData, base64Encoded = false }) => learn(learnable(base64Encoded ? Buffer.from(postData, "base64").toString() : postData))),
      Effect.andThen(Effect.sync(() => void missing.delete(body))),
      Effect.catchTag("Refused", () => Effect.sync(() => void (body.isForgivable = loaderId === request && isUpload(sent.request.headers)))),
      Effect.ignore,
    );
  };

  const isForgiven = (request: string) => (failed.has(request) ? undisplayed : redirected).has(request);

  return {
    see: (event) => {
      switch (event.method) {
        case "Network.requestWillBeSentExtraInfo": {
          const onWire = Option.getOrUndefined(Emptied(event.params));
          if (onWire !== undefined && Object.entries(onWire.headers).some(([name, value]) => /^content-length$/iu.test(name) && value.trim() === "0")) empty.add(onWire.requestId);
          return undefined;
        }
        case "Network.responseReceived":
          Option.map(Answered(event.params), ({ requestId, frameId, response: { url, status } }) => {
            answers.set(frameId, { request: requestId, url: withoutFragment(url) });
            if (isWithoutDocument(status)) undisplayed.add(requestId);
          });
          return undefined;
        case "Page.downloadWillBegin":
          Option.map(Downloaded(event.params), ({ frameId, url }) => {
            const answer = answers.get(frameId);
            if (answer?.url === withoutFragment(url)) undisplayed.add(answer.request);
          });
          return undefined;
        case "Page.frameNavigated":
          Option.map(Navigated(event.params), ({ frame }) => answers.delete(frame.id));
          return undefined;
        case "Network.loadingFailed":
          Option.map(Named(event.params), ({ requestId }) => failed.add(requestId));
          return undefined;
        case "Network.webSocketFrameSent":
          if (Option.isSome(Unshown(event.params))) missing.add({ document: document() });
          return undefined;
        case "Network.requestWillBeSent":
          Option.map(Redirected(event.params), ({ requestId }) => redirected.add(requestId));
          return reads(event);
        default:
          return undefined;
      }
    },
    missing: () =>
      [...missing].filter(({ request, document: of, isForgivable = false }) => [of, request].includes(document()) && (request === undefined || !(empty.has(request) || (isForgivable && isForgiven(request))))).length,
  };
};
