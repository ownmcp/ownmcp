import { Option, Schema } from "effect";
import type { Event } from "../supervisor.ts";
import { bodyLimits, type HeldBody, kindOf } from "./body.ts";
import type { Compared } from "./compared.ts";
import { declaresBody, HeaderFields, type Headers, typeOf } from "./headers.ts";
import type { Room } from "./room.ts";
import type { Scope, Source } from "./scope.ts";

export interface Place {
  readonly script: string;
  readonly line: number;
  readonly column: number;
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
  readonly at: number;
  readonly redirect: boolean;
  readonly headers: Headers;
  readonly stack: ReadonlyArray<Place>;
  sent: HeldBody;
  status: number | null;
  answered: Headers;
  received: HeldBody;
  failed: boolean;
  size: number;
}

export interface Hops {
  readonly see: (event: Event) => Hop | undefined;
  readonly overhear: (event: Event) => void;
  readonly list: () => ReadonlyArray<Hop>;
  readonly sockets: () => { readonly sent: number; readonly received: number };
  readonly excluded: () => number;
  readonly stop: () => void;
  readonly clear: () => void;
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
    initiator: Schema.optionalKey(Schema.Struct({ stack: Schema.optionalKey(Stack) })),
    redirectResponse: Schema.optionalKey(Schema.Struct({ status: Schema.Number, headers: HeaderFields })),
    type: Schema.optionalKey(Schema.String),
    frameId: Schema.optionalKey(Schema.String),
  }),
);
const Responded = Schema.decodeUnknownOption(Schema.Struct({ requestId: Schema.String, response: Schema.Struct({ status: Schema.Number, headers: HeaderFields, mimeType: Schema.optionalKey(Schema.String) }) }));
const Arrived = Schema.decodeUnknownOption(Schema.Struct({ requestId: Schema.String, dataLength: Schema.Number }));
const Ended = Schema.decodeUnknownOption(Schema.Struct({ requestId: Schema.String }));

const bodiless = new Set([101, 204, 205, 304]);

const code = new Set(["Script", "Stylesheet"]);

const pictured = new Set(["Font", "Image", "Media"]);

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

const sizeOf = (headers: Headers) => Object.entries(headers).reduce((sum, [name, value]) => sum + name.length + value.length, 0);

const describing = (headers: Headers): Headers => Object.fromEntries(Object.entries(headers).filter(([name, value]) => /^content-(?:type|length)$/iu.test(name) && value.length < base));

export interface Rooms {
  readonly bodies: Room;
  readonly entries: Room;
}

export const makeHops = (scope: Scope, { bodies, entries }: Rooms, compared: Compared): Hops => {
  const hops: Array<Hop> = [];
  const open = new Map<string, Hop>();
  const occurrences = new Map<string, number>();
  const sockets = { sent: 0, received: 0 };
  let [excluded, stopped] = [0, false];

  const keyOf = (event: Event, request: string) => `${event.sessionId}/${request}`;

  const settled = (key: string, received: HeldBody, failed = false) => {
    const hop = open.get(key);
    if (hop === undefined) return undefined;
    open.delete(key);
    hop.received = received;
    hop.failed = failed;
    return hop;
  };

  const answered = (hop: Hop, status: number, headers: Headers) => {
    hop.status = status;
    hop.answered = entries.take(sizeOf(headers)) ? headers : describing(headers);
  };

  const requested = (event: Event) => {
    const sent = Option.getOrUndefined(Requested(event.params));
    if (sent === undefined || !/^https?:/iu.test(sent.request.url)) return;
    const source = scope.sourceOf(event, sent.frameId);
    if (source === undefined) {
      excluded += 1;
      compared.passing(event);
      return;
    }
    const key = keyOf(event, sent.requestId);
    const before = open.get(key);
    if (before !== undefined && sent.redirectResponse !== undefined) {
      answered(before, sent.redirectResponse.status, sent.redirectResponse.headers);
      settled(key, { state: declaresBody(sent.redirectResponse.headers) ? "unavailable" : "absent" });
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
    const occurrence = occurrences.get(key) ?? 0;
    occurrences.set(key, occurrence + 1);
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
      redirect: sent.redirectResponse !== undefined,
      headers,
      stack,
      sent: body ?? { state: hasPostData === true ? "unavailable" : "absent" },
      status: null,
      answered: {},
      received: { state: "incomplete" },
      failed: false,
      size: 0,
    };
    hops.push(hop);
    open.set(key, hop);
  };

  const finished = (event: Event): Hop | undefined => {
    const ended = Option.getOrUndefined(Ended(event.params));
    const hop = ended === undefined ? undefined : settled(keyOf(event, ended.requestId), { state: "unavailable" });
    if (hop === undefined || hop.status === null) return undefined;
    if (hop.method === "HEAD" || bodiless.has(hop.status)) {
      hop.received = { state: "absent" };
      return undefined;
    }
    const kind = kindOf(typeOf(hop.answered));
    if (code.has(hop.type) || kind === undefined || (kind === "bytes" && pictured.has(hop.type))) {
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

  const see = (event: Event): Hop | undefined => {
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
      case "Network.responseReceived": {
        const seen = Option.getOrUndefined(Responded(event.params));
        const hop = seen === undefined ? undefined : open.get(keyOf(event, seen.requestId));
        if (seen !== undefined && hop !== undefined) answered(hop, seen.response.status, seen.response.headers);
        return undefined;
      }
      case "Network.dataReceived": {
        const data = Option.getOrUndefined(Arrived(event.params));
        const hop = data === undefined ? undefined : open.get(keyOf(event, data.requestId));
        if (data !== undefined && hop !== undefined) hop.size += data.dataLength;
        return undefined;
      }
      case "Network.loadingFinished":
        return finished(event);
      case "Network.loadingFailed": {
        const ended = Option.getOrUndefined(Ended(event.params));
        if (ended !== undefined) settled(keyOf(event, ended.requestId), { state: "incomplete" }, true);
        return undefined;
      }
      case "Network.webSocketFrameSent":
        sockets.sent += 1;
        return undefined;
      case "Network.webSocketFrameReceived":
        sockets.received += 1;
        return undefined;
      default:
        return undefined;
    }
  };

  const clear = () => {
    hops.length = 0;
    open.clear();
    occurrences.clear();
    bodies.clear();
    entries.clear();
    compared.clear();
  };

  return {
    see,
    overhear,
    list: () => hops,
    sockets: () => sockets,
    excluded: () => excluded,
    stop: () => {
      stopped = true;
      clear();
    },
    clear,
  };
};
