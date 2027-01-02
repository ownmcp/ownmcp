import { Option, Schema } from "effect";
import type { Event } from "../supervisor.ts";
import { bodyLimits, type HeldBody, kindOf } from "./body.ts";
import type { Compared } from "./compared.ts";
import { declaresBody, HeaderFields, type Headers, lengthOf, typeOf } from "./headers.ts";
import { frameIn, type Message } from "./messages.ts";
import type { Room } from "./room.ts";
import type { Scope, Source } from "./scope.ts";

export interface Place {
  readonly script: string;
  readonly line: number;
  readonly column: number;
}

export interface Failure {
  readonly error?: string;
  readonly blocked?: string;
  readonly cors?: string;
  readonly canceled?: true;
}

export interface Hop {
  readonly reference: number;
  readonly session: string;
  readonly request: string;
  readonly occurrence: number;
  readonly source: Source;
  readonly method: string;
  readonly address: string;
  readonly type: string;
  readonly frame: string | undefined;
  readonly loader: string;
  readonly document: string;
  at: number;
  began: number | undefined;
  readonly redirect: boolean;
  readonly redirectedFrom: number | undefined;
  headers: Headers;
  readonly stack: ReadonlyArray<Place>;
  sent: HeldBody;
  isForm?: true;
  sentSize?: number;
  wire?: number;
  status: number | null;
  answered: Headers;
  charset: string | undefined;
  received: HeldBody;
  failure: Failure | undefined;
  ended: number | undefined;
  size: number | undefined;
  streamed?: true;
}

export interface Hops {
  readonly see: (event: Event, now: number) => Hop | undefined;
  readonly overhear: (event: Event) => void;
  readonly openAt: (event: Event) => Hop | undefined;
  readonly list: () => ReadonlyArray<Hop>;
  readonly messages: () => ReadonlyArray<Message>;
  readonly sockets: () => { readonly sent: number; readonly received: number };
  readonly excluded: () => number;
  readonly stop: () => void;
}

interface Stack {
  readonly callFrames: ReadonlyArray<{ readonly scriptId: string; readonly lineNumber: number; readonly columnNumber: number }>;
  readonly parent?: Stack;
}
const Stack: Schema.Codec<Stack> = Schema.Struct({
  callFrames: Schema.Array(Schema.Struct({ scriptId: Schema.String, lineNumber: Schema.Number, columnNumber: Schema.Number })),
  parent: Schema.optionalKey(Schema.suspend((): Schema.Codec<Stack> => Stack)),
});

const Requested = Schema.decodeUnknownOption(
  Schema.Struct({
    requestId: Schema.String,
    loaderId: Schema.String,
    request: Schema.Struct({ url: Schema.String, method: Schema.String, headers: HeaderFields, postData: Schema.optionalKey(Schema.String), hasPostData: Schema.optionalKey(Schema.Boolean) }),
    wallTime: Schema.Number,
    timestamp: Schema.optionalKey(Schema.Number),
    initiator: Schema.optionalKey(Schema.Struct({ stack: Schema.optionalKey(Stack) })),
    redirectResponse: Schema.optionalKey(Schema.Struct({ status: Schema.Number, headers: HeaderFields })),
    type: Schema.optionalKey(Schema.String),
    frameId: Schema.optionalKey(Schema.String),
  }),
);
const OnWire = Schema.decodeUnknownOption(Schema.Struct({ requestId: Schema.String, headers: HeaderFields }));
const Responded = Schema.decodeUnknownOption(Schema.Struct({ requestId: Schema.String, response: Schema.Struct({ status: Schema.Number, headers: HeaderFields, mimeType: Schema.optionalKey(Schema.String), charset: Schema.optionalKey(Schema.String) }) }));
const Arrived = Schema.decodeUnknownOption(Schema.Struct({ requestId: Schema.String, dataLength: Schema.Number }));
const Ended = Schema.decodeUnknownOption(Schema.Struct({ requestId: Schema.String }));
const Timed = Schema.decodeUnknownOption(Schema.Struct({ timestamp: Schema.Number }));
const Failed = Schema.decodeUnknownOption(
  Schema.Struct({
    requestId: Schema.String,
    errorText: Schema.optionalKey(Schema.String),
    canceled: Schema.optionalKey(Schema.Boolean),
    blockedReason: Schema.optionalKey(Schema.String),
    corsErrorStatus: Schema.optionalKey(Schema.Struct({ corsError: Schema.String })),
  }),
);

const Opened = Schema.decodeUnknownOption(Schema.Struct({ requestId: Schema.String, url: Schema.String }));
const Shaken = Schema.decodeUnknownOption(Schema.Struct({ requestId: Schema.String, timestamp: Schema.Number, wallTime: Schema.Number, request: Schema.Struct({ headers: HeaderFields }) }));
const Broken = Schema.decodeUnknownOption(Schema.Struct({ requestId: Schema.String, errorMessage: Schema.String }));

const named = (text: string | undefined, shape = /^[A-Za-z][A-Za-z-]{0,63}$/u) => (text !== undefined && shape.test(text) ? text : undefined);

const failureIn = ({ errorText, canceled, blockedReason, corsErrorStatus }: Omit<Option.Option.Value<ReturnType<typeof Failed>>, "requestId">): Failure => {
  const [error, blocked, cors] = [named(errorText, /^net::[A-Z\d_]{1,64}$/u), named(blockedReason), named(corsErrorStatus?.corsError)];
  return { ...(error === undefined ? {} : { error }), ...(blocked === undefined ? {} : { blocked }), ...(cors === undefined ? {} : { cors }), ...(canceled === true ? { canceled } : {}) };
};

const bodiless = new Set([101, 204, 205, 304]);

const code = new Set(["Script", "Stylesheet"]);

const pictured = new Set(["Font", "Image", "Media"]);
const isText = ({ type, answered }: Hop) => {
  const kind = kindOf(typeOf(answered));
  return !code.has(type) && kind !== undefined && !(kind === "bytes" && pictured.has(type));
};

export const isStreamed = (hop: Hop) => hop.method !== "HEAD" && hop.status !== null && !bodiless.has(hop.status) && isText(hop) && /^(?:utf-?8|us-ascii)?$/iu.test(hop.charset ?? "");

const placesIn = (stack: Stack | undefined): ReadonlyArray<Place> => {
  const places: Array<Place> = [];
  for (let at = stack; at !== undefined; at = at.parent) places.push(...at.callFrames.map(({ scriptId, lineNumber, columnNumber }) => ({ script: scriptId, line: lineNumber, column: columnNumber })));
  return places;
};

export const heldIn = (room: Room, text: string): HeldBody => {
  const size = Buffer.byteLength(text);
  return size <= bodyLimits.decoded && room.take(size) ? { state: "held", text } : { state: "overLimit" };
};

const base = 1024;

const ofMessage = 128;

export const socketKind = "WebSocket";

const sizeOf = (headers: Headers) => Object.entries(headers).reduce((sum, [name, value]) => sum + name.length + value.length, 0);

const describing = (headers: Headers): Headers => Object.fromEntries(Object.entries(headers).filter(([name, value]) => /^content-(?:type|length)$/iu.test(name) && value.length < base));

export interface Rooms {
  readonly bodies: Room;
  readonly entries: Room;
}

export const makeHops = (scope: Scope, { bodies, entries }: Rooms, compared: Compared): Hops => {
  const hops: Array<Hop> = [];
  const messages: Array<Message> = [];
  const open = new Map<string, Hop>();
  const occurrences = new Map<string, number>();
  const early = new Map<string, number>();
  const sockets = { sent: 0, received: 0 };
  let [excluded, stopped] = [0, false];

  const keyOf = (event: Event, request: string) => `${event.sessionId}/${request}`;

  const settled = (event: Event, key: string, received: HeldBody, failure?: Failure) => {
    const hop = open.get(key);
    if (hop === undefined) return undefined;
    open.delete(key);
    hop.received = received;
    hop.failure = failure;
    const now = Option.getOrUndefined(Timed(event.params))?.timestamp;
    if (now !== undefined && hop.began !== undefined) hop.ended = hop.at + Math.max(0, now - hop.began) * 1000;
    return hop;
  };

  const answered = (hop: Hop, status: number, headers: Headers) => {
    hop.status = status;
    hop.answered = entries.take(sizeOf(headers)) ? headers : describing(headers);
  };

  const requested = (event: Event) => {
    const sent = Option.getOrUndefined(Requested(event.params));
    if (sent === undefined) return;
    const key = keyOf(event, sent.requestId);
    const occurrence = occurrences.get(key) ?? 0;
    occurrences.set(key, occurrence + 1);
    if (!/^https?:/iu.test(sent.request.url)) return;
    const source = scope.sourceOf(event, sent.frameId);
    if (source === undefined) {
      excluded += 1;
      compared.passing(event);
      return;
    }
    const before = open.get(key);
    if (before !== undefined && sent.redirectResponse !== undefined) {
      answered(before, sent.redirectResponse.status, sent.redirectResponse.headers);
      settled(event, key, { state: declaresBody(sent.redirectResponse.headers) ? "unavailable" : "absent" });
    }
    const { method, url, headers, postData, hasPostData } = sent.request;
    const stack = placesIn(sent.initiator?.stack);
    if (!entries.take(base + url.length + sizeOf(headers) + stack.length * 64)) {
      excluded += 1;
      compared.passing(event);
      return;
    }
    const body = postData === undefined ? undefined : heldIn(bodies, postData);
    if (body?.state === "overLimit") compared.passing(event);
    const hop: Hop = {
      reference: hops.length + 1,
      session: event.sessionId ?? "",
      request: sent.requestId,
      occurrence,
      source,
      method,
      address: url,
      type: sent.type ?? "Other",
      frame: sent.frameId,
      loader: sent.loaderId,
      document: scope.document(),
      at: sent.wallTime * 1000,
      began: sent.timestamp,
      redirect: sent.redirectResponse !== undefined,
      redirectedFrom: sent.redirectResponse === undefined ? undefined : before?.reference,
      headers,
      stack,
      sent: body ?? { state: hasPostData === true ? "unavailable" : "absent" },
      status: null,
      answered: {},
      charset: undefined,
      received: { state: "incomplete" },
      failure: undefined,
      ended: undefined,
      size: undefined,
    };
    const wire = early.get(key);
    if (wire !== undefined) hop.wire = wire;
    early.delete(key);
    hops.push(hop);
    open.set(key, hop);
  };

  const onWire = (event: Event) => {
    const seen = Option.getOrUndefined(OnWire(event.params));
    const length = seen === undefined ? undefined : lengthOf(seen.headers);
    if (seen === undefined || length === undefined) return;
    const key = keyOf(event, seen.requestId);
    const hop = open.get(key);
    if (hop !== undefined && hop.wire === undefined) hop.wire = length;
    else early.set(key, length);
  };

  const connects = (event: Event, requestId: string, address: string, now: number): Hop | undefined => {
    if (!entries.take(base + address.length)) {
      excluded += 1;
      return undefined;
    }
    const hop: Hop = {
      reference: hops.length + 1,
      session: event.sessionId ?? "",
      request: requestId,
      occurrence: 0,
      source: "page",
      method: "GET",
      address,
      type: socketKind,
      frame: undefined,
      loader: scope.document(),
      document: scope.document(),
      at: now,
      began: undefined,
      redirect: false,
      redirectedFrom: undefined,
      headers: {},
      stack: [],
      sent: { state: "absent" },
      status: null,
      answered: {},
      charset: undefined,
      received: { state: "absent" },
      failure: undefined,
      ended: undefined,
      size: undefined,
    };
    hops.push(hop);
    open.set(keyOf(event, requestId), hop);
    return hop;
  };

  const shaken = (event: Event) => {
    const seen = Option.getOrUndefined(Shaken(event.params));
    const hop = seen === undefined ? undefined : open.get(keyOf(event, seen.requestId));
    if (seen === undefined || hop === undefined) return;
    [hop.at, hop.began] = [seen.wallTime * 1000, seen.timestamp];
    const { headers } = seen.request;
    hop.headers = entries.take(sizeOf(headers)) ? headers : describing(headers);
  };

  const carried = (event: Event, isSent: boolean, now: number) => {
    sockets[isSent ? "sent" : "received"] += 1;
    const frame = frameIn(event);
    if (frame === undefined) return;
    const hop = open.get(keyOf(event, frame.requestId)) ?? connects(event, frame.requestId, "", now);
    if (hop === undefined) return;
    if (!entries.take(ofMessage)) {
      excluded += 1;
      return;
    }
    hop.began ??= frame.timestamp;
    const at = frame.timestamp === undefined || hop.began === undefined ? now : hop.at + Math.max(0, frame.timestamp - hop.began) * 1000;
    const content: HeldBody = frame.state !== "text" ? { state: frame.state } : heldIn(bodies, frame.text ?? "");
    messages.push({ socket: hop.reference, document: scope.document(), at, isSent, content, size: frame.size });
  };

  const disconnects = (event: Event, requestId: string, failure?: Failure) => {
    const key = keyOf(event, requestId);
    if (open.get(key)?.type === socketKind) settled(event, key, { state: "absent" }, failure);
  };

  const finished = (event: Event): Hop | undefined => {
    const ended = Option.getOrUndefined(Ended(event.params));
    const hop = ended === undefined ? undefined : settled(event, keyOf(event, ended.requestId), { state: "unavailable" });
    if (hop !== undefined) hop.size ??= 0;
    if (hop === undefined || hop.status === null) return undefined;
    if (hop.method === "HEAD" || bodiless.has(hop.status)) {
      hop.received = { state: "absent" };
      return undefined;
    }
    if (!isText(hop)) {
      hop.received = { state: "unsupported" };
      return undefined;
    }
    return hop;
  };

  const overhear = (event: Event) => {
    if (stopped || !scope.hears(event)) return;
    compared.learn(event);
    compared.passing(event);
  };

  const see = (event: Event, now: number): Hop | undefined => {
    if (stopped || !scope.hears(event)) return undefined;
    compared.learn(event);
    if (scope.isClosed() || !scope.holds(event)) {
      compared.passing(event);
      return undefined;
    }
    switch (event.method) {
      case "Network.requestWillBeSent":
        requested(event);
        return undefined;
      case "Network.requestWillBeSentExtraInfo":
        onWire(event);
        return undefined;
      case "Network.webSocketHandshakeResponseReceived":
      case "Network.responseReceived": {
        const seen = Option.getOrUndefined(Responded(event.params));
        const hop = seen === undefined ? undefined : open.get(keyOf(event, seen.requestId));
        if (seen !== undefined && hop !== undefined) {
          answered(hop, seen.response.status, seen.response.headers);
          hop.charset = seen.response.charset;
        }
        return undefined;
      }
      case "Network.dataReceived": {
        const data = Option.getOrUndefined(Arrived(event.params));
        const hop = data === undefined ? undefined : open.get(keyOf(event, data.requestId));
        if (data !== undefined && hop !== undefined) hop.size = (hop.size ?? 0) + data.dataLength;
        return undefined;
      }
      case "Network.loadingFinished":
        return finished(event);
      case "Network.loadingFailed": {
        const ended = Option.getOrUndefined(Failed(event.params));
        if (ended !== undefined) settled(event, keyOf(event, ended.requestId), { state: "incomplete" }, failureIn(ended));
        return undefined;
      }
      case "Network.webSocketFrameSent":
        carried(event, true, now);
        return undefined;
      case "Network.webSocketFrameReceived":
        carried(event, false, now);
        return undefined;
      case "Network.webSocketCreated": {
        const opened = Option.getOrUndefined(Opened(event.params));
        if (opened !== undefined) connects(event, opened.requestId, opened.url, now);
        return undefined;
      }
      case "Network.webSocketWillSendHandshakeRequest":
        shaken(event);
        return undefined;
      case "Network.webSocketFrameError": {
        const broken = Option.getOrUndefined(Broken(event.params));
        if (broken !== undefined) disconnects(event, broken.requestId, failureIn({ errorText: /net::[A-Z\d_]+/u.exec(broken.errorMessage)?.[0] ?? "" }));
        return undefined;
      }
      case "Network.webSocketClosed": {
        const closed = Option.getOrUndefined(Ended(event.params));
        if (closed !== undefined) disconnects(event, closed.requestId);
        return undefined;
      }
      default:
        return undefined;
    }
  };

  const stop = () => {
    stopped = true;
    hops.length = 0;
    messages.length = 0;
    open.clear();
    occurrences.clear();
    early.clear();
    bodies.clear();
    entries.clear();
    compared.clear();
  };

  return {
    see,
    overhear,
    openAt: (event) => {
      const named = Option.getOrUndefined(Ended(event.params));
      return named === undefined ? undefined : open.get(keyOf(event, named.requestId));
    },
    list: () => hops,
    messages: () => messages,
    sockets: () => sockets,
    excluded: () => excluded,
    stop,
  };
};
