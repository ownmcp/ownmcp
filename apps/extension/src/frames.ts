import { Option, Schema } from "effect";
import { originOf } from "./access.ts";
import { isPlain } from "./plain.ts";
import { type Headers, marker, type Values } from "./values.ts";

const HeaderFields = Schema.Record(Schema.String, Schema.String);

type Stack = {
  readonly callFrames: ReadonlyArray<{ readonly scriptId: string; readonly lineNumber: number; readonly columnNumber: number }>;
  readonly parent?: Stack;
};

const Stack: Schema.Codec<Stack> = Schema.Struct({
  callFrames: Schema.Array(Schema.Struct({ scriptId: Schema.String, lineNumber: Schema.Number, columnNumber: Schema.Number })),
  parent: Schema.optionalKey(Schema.suspend((): Schema.Codec<Stack> => Stack)),
});

const place = { requestId: Schema.String, timestamp: Schema.Number };

const Requested = Schema.Struct({
  ...place,
  loaderId: Schema.String,
  request: Schema.Struct({ url: Schema.String, method: Schema.String, headers: HeaderFields, postData: Schema.optionalKey(Schema.String), hasPostData: Schema.optionalKey(Schema.Boolean) }),
  wallTime: Schema.Number,
  initiator: Schema.optionalKey(Schema.Struct({ stack: Schema.optionalKey(Stack) })),
  redirectResponse: Schema.optionalKey(Schema.Struct({ status: Schema.Number, headers: HeaderFields })),
  type: Schema.optionalKey(Schema.String),
  frameId: Schema.optionalKey(Schema.String),
});

const Answered = Schema.Struct({ ...place, response: Schema.Struct({ status: Schema.Number, headers: HeaderFields, mimeType: Schema.optionalKey(Schema.String) }) });

const Arrived = Schema.Struct({ ...place, dataLength: Schema.Number });

const Placed = Schema.Struct(place);

const Event = Schema.Union([
  Schema.Struct({ method: Schema.Literal("Network.requestWillBeSent"), params: Requested }),
  Schema.Struct({ method: Schema.Literal("Network.responseReceived"), params: Answered }),
  Schema.Struct({ method: Schema.Literal("Network.dataReceived"), params: Arrived }),
  Schema.Struct({ method: Schema.Literals(["Network.loadingFinished", "Network.loadingFailed"]), params: Placed }),
  Schema.Struct({ method: Schema.Literals(["Network.webSocketFrameSent", "Network.webSocketFrameReceived"]), params: Placed }),
]);

export type Event = typeof Event.Type;

const decodeEvent = Schema.decodeUnknownOption(Event);

export const eventIn = (method: string, params: unknown): Event | undefined => Option.getOrUndefined(decodeEvent({ method, params }));

export const extraEvents: Readonly<Record<string, "sent" | "answered" | undefined>> = { "Network.requestWillBeSentExtraInfo": "sent", "Network.responseReceivedExtraInfo": "answered" };

export const extraIn = Schema.decodeUnknownOption(Schema.Struct({ requestId: Schema.String, headers: HeaderFields }));

export const announcedBefore = Schema.decodeUnknownOption(Schema.Struct({ documentURL: Schema.String, redirectHasExtraInfo: Schema.optionalKey(Schema.Boolean) }));

export const announcesExtra = Schema.is(Schema.Struct({ hasExtraInfo: Schema.Literal(true) }));

const withheldHeaders = new Set(["cookie", "set-cookie"]);

const mapped = (headers: Headers, change: (value: string) => string): Headers =>
  Object.fromEntries(Object.entries(headers).flatMap(([name, value]) => (withheldHeaders.has(name.toLowerCase()) ? [] : [[name, change(value)]])));

type Change = { readonly address: (url: string) => string; readonly header: (value: string) => string; readonly body: (text: string) => string | undefined };

const changed = (event: Event, { address, header, body }: Change): Event => {
  if (event.method === "Network.responseReceived") {
    const { response } = event.params;
    return { ...event, params: { ...event.params, response: { ...response, headers: mapped(response.headers, header) } } };
  }
  if (event.method !== "Network.requestWillBeSent") return event;
  const { request, redirectResponse } = event.params;
  const { postData, ...rest } = request;
  const written = postData === undefined ? undefined : body(postData);
  return {
    ...event,
    params: {
      ...event.params,
      request: { ...rest, url: address(request.url), headers: mapped(request.headers, header), ...(written === undefined ? {} : { postData: written }) },
      ...(redirectResponse === undefined ? {} : { redirectResponse: { ...redirectResponse, headers: mapped(redirectResponse.headers, header) } }),
    },
  };
};

const ifPlain = (text: string) => (isPlain(text) ? text : marker);

const plainAddress = (address: string) => {
  const [origin, url] = [originOf(address), URL.parse(address)];
  if (origin === undefined || url === null) return marker;
  const path = url.pathname.split("/").map(ifPlain).join("/");
  const pairs = url.search.slice(1).split("&").map((pair) => pair.split("=").map(ifPlain).join("="));
  return `${origin}${path}${url.search === "" ? "" : `?${pairs.join("&")}`}`;
};

export const withoutPostData = (event: Event) => changed(event, { address: (url) => url, header: (value) => value, body: () => undefined });

export const plainAlone = (event: Event) => changed(event, { address: plainAddress, header: ifPlain, body: () => undefined });

export const withoutTexts = (event: Event) => changed(event, { address: () => marker, header: () => marker, body: () => undefined });

export const withoutValues = (event: Event, values: Values) => changed(event, { address: values.inText, header: values.inText, body: values.inBody });

export const typeOf = (headers: Headers) => Object.entries(headers).find(([name]) => name.toLowerCase() === "content-type")?.[1];

export const isText = (type: string | undefined) => {
  if (type === undefined) return true;
  const essence = (type.split(";")[0] ?? "").trim().toLowerCase();
  return /^[\w.+-]+\/(?:[\w.+-]+\+)?json$|^application\/x-www-form-urlencoded$|^text\/|^application\/(?:[\w.-]+\+)?xml$|^application\/(?:(?:x-)?javascript|ecmascript|graphql|(?:x-)?ndjson|json-seq|stream\+json)$/u.test(essence);
};
