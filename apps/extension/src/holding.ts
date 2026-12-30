import { maxBodyBytes } from "@ownmcp.dev/protocol/companion";
import { Deferred, Duration, Effect, Option, Schema } from "effect";
import { announcedBefore, announcesExtra, type Event, eventIn, extraEvents, extraIn, isText, plainAlone, typeOf, withoutPostData, withoutTexts, withoutValues } from "./frames.ts";
import { openValues } from "./values.ts";

export const maxHeldBytes = 67_108_864;

export const longestWait = Duration.seconds(2);

export type Frame = { readonly sequence: number; readonly event: Event; readonly body?: string };

type Held = {
  frames: Frame[];
  bytes: number;
  announced: number;
  received: number;
  type: string | undefined;
  isAnswered: boolean;
  hasEnded: boolean;
  isReading: boolean;
  isLate: boolean;
};

export type Holding = {
  readonly see: (method: string, params: unknown) => void;
  readonly pass: (isPassing: boolean) => void;
  readonly settle: Effect.Effect<void>;
  readonly drop: () => number;
};

type Around = {
  readonly origin: string;
  readonly mainFrame: () => string | undefined;
  readonly bodyOf: (request: string) => Effect.Effect<unknown>;
  readonly send: (frame: Frame) => void;
  readonly leave: () => void;
  readonly run: (effect: Effect.Effect<void>) => void;
};

const Body = Schema.decodeUnknownOption(Schema.Struct({ body: Schema.String, base64Encoded: Schema.Boolean }));

const textIn = (answer: unknown) =>
  Option.getOrUndefined(
    Option.flatMap(Body(answer), ({ body, base64Encoded }) =>
      base64Encoded ? Option.liftThrowable(() => new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Uint8Array.fromBase64(body)))() : Option.some(body),
    ),
  );

const bytesOf = (text: string) => new TextEncoder().encode(text);

const isSocket = ({ method }: Event) => method === "Network.webSocketFrameSent" || method === "Network.webSocketFrameReceived";

export const openHolding = ({ origin, mainFrame, bodyOf, send, leave, run }: Around): Holding => {
  const values = openValues();
  const requests = new Map<string, Held>();
  const extras = new Map<string, { sent: number; answered: number }>();
  const quiet = Deferred.makeUnsafe<void>();
  let sockets: Frame[] = [];
  let [sequence, bytes] = [0, 0];
  let [isPassing, isSettling, isOver] = [false, false, false];

  const next = () => {
    const place = sequence;
    sequence += 1;
    return place;
  };

  const extrasOf = (id: string) => {
    const counted = extras.get(id) ?? { sent: 0, answered: 0 };
    extras.set(id, counted);
    return counted;
  };

  const cleaned = ({ sequence: place, event, body }: Frame) =>
    values.withinBudget((): Frame => ({ sequence: place, event: withoutValues(event, values), ...(body === undefined ? {} : { body: bytesOf(values.inBody(body)).toBase64() }) }));

  const outgoing = (frame: Frame): Frame => {
    const { sequence: place, event } = frame;
    return cleaned(frame) ?? cleaned({ sequence: place, event: plainAlone(event) }) ?? { sequence: place, event: withoutTexts(event) };
  };

  const lookQuiet = () => {
    if (isSettling && isPassing && ![...requests.values()].some(({ hasEnded }) => hasEnded)) Deferred.doneUnsafe(quiet, Effect.void);
  };

  const isWhole = (id: string, { announced, isAnswered, hasEnded }: Held) => {
    const { sent, answered } = extrasOf(id);
    return answered >= announced && (isAnswered ? sent >= announced : hasEnded && sent > announced);
  };

  const release = (id: string) => {
    const held = requests.get(id);
    if (held === undefined || !isPassing || isOver) return;
    const isComplete = isWhole(id, held);
    if (isComplete ? held.isReading : !held.isLate) return;
    for (const { sequence: place, event, body } of held.frames) send(outgoing(isComplete ? { sequence: place, event, ...(body === undefined ? {} : { body }) } : { sequence: place, event: plainAlone(event) }));
    bytes -= held.bytes;
    held.frames = [];
    held.bytes = 0;
    if (!held.hasEnded) return;
    requests.delete(id);
    extras.delete(id);
    lookQuiet();
  };

  const hold = (held: Held, event: Event) => {
    const sizeOf = ({ params }: Event) => bytesOf(JSON.stringify(params)).length;
    const fits = bytes + sizeOf(event) <= maxHeldBytes;
    const kept = fits ? event : withoutPostData(event);
    const size = sizeOf(kept);
    held.frames.push({ sequence: next(), event: kept });
    held.bytes += size;
    bytes += size;
  };

  const readBody = (id: string, held: Held) => {
    held.isReading = true;
    run(
      Effect.map(bodyOf(id), (answer) => {
        if (!held.isReading || requests.get(id) !== held) return;
        held.isReading = false;
        const [text, last] = [textIn(answer), held.frames.at(-1)];
        const size = text === undefined ? 0 : bytesOf(text).length;
        if (text !== undefined && text !== "" && last !== undefined && size <= maxBodyBytes && bytes + size <= maxHeldBytes) {
          held.frames[held.frames.length - 1] = { ...last, body: text };
          held.bytes += size;
          bytes += size;
        }
        release(id);
      }),
    );
  };

  const finish = (id: string, held: Held) => {
    held.hasEnded = true;
    run(
      Effect.andThen(
        Effect.sleep(longestWait),
        Effect.sync(() => {
          held.isLate = true;
          if (requests.get(id) === held) release(id);
        }),
      ),
    );
  };

  const request = (event: Extract<Event, { readonly method: "Network.requestWillBeSent" }>, params: unknown) => {
    const { requestId: id, frameId } = event.params;
    if (frameId === undefined || frameId !== mainFrame()) return;
    const before = Option.getOrUndefined(announcedBefore(params));
    const document = URL.parse(before?.documentURL ?? "");
    if (document?.protocol === "data:") return;
    const isElsewhere = document?.origin !== origin;
    const known = requests.get(id);
    if (known === undefined && isSettling) return isElsewhere ? leave() : undefined;
    const held = known ?? { frames: [], bytes: 0, announced: 0, received: 0, type: undefined, isAnswered: false, hasEnded: false, isReading: false, isLate: false };
    requests.set(id, held);
    if (before?.redirectHasExtraInfo === true) held.announced += 1;
    hold(held, event);
    if (isElsewhere) leave();
  };

  const see = (method: string, params: unknown) => {
    if (isOver) return;
    const side = extraEvents[method];
    if (side !== undefined) {
      const extra = Option.getOrUndefined(extraIn(params));
      if (extra === undefined) return;
      values.learn(extra.headers);
      extrasOf(extra.requestId)[side] += 1;
      return release(extra.requestId);
    }
    const event = eventIn(method, params);
    if (event === undefined) return;
    if (event.method === "Network.requestWillBeSent") return request(event, params);
    if (isSocket(event)) {
      const frame = { sequence: next(), event };
      return isPassing ? send(frame) : void sockets.push(frame);
    }
    const id = event.params.requestId;
    const held = requests.get(id);
    if (held === undefined) return;
    hold(held, event);
    if (event.method === "Network.responseReceived") {
      held.isAnswered = true;
      held.type = typeOf(event.params.response.headers);
      if (announcesExtra(params)) held.announced += 1;
    }
    if (event.method === "Network.dataReceived") held.received += event.params.dataLength;
    if (event.method === "Network.loadingFinished" || event.method === "Network.loadingFailed") finish(id, held);
    if (event.method === "Network.loadingFinished" && held.isAnswered && isText(held.type) && held.received <= maxBodyBytes) readBody(id, held);
    release(id);
  };

  const releaseAll = () => {
    for (const id of [...requests.keys()]) release(id);
  };

  return {
    see,
    pass: (passes) => {
      isPassing = passes;
      if (!passes || isOver) return;
      for (const frame of sockets) send(frame);
      sockets = [];
      releaseAll();
      lookQuiet();
    },
    settle: Effect.gen(function* () {
      isSettling = true;
      lookQuiet();
      yield* Effect.raceFirst(Deferred.await(quiet), Effect.sleep(longestWait));
      for (const held of requests.values()) {
        held.isReading = false;
        held.isLate = true;
      }
      releaseAll();
    }),
    drop: () => {
      const missing = [...requests.values()].filter(({ frames }) => frames.length > 0).length;
      isOver = true;
      requests.clear();
      extras.clear();
      sockets = [];
      bytes = 0;
      return missing;
    },
  };
};
