import { memoryCustodian } from "@ownmcp.dev/core/redact";
import { Effect, PubSub } from "effect";
import { type ActionSeen, makeMarks, type Observation, type Observed, type Receipt, record, type Recorder, type RecorderOptions } from "../authoring/recorder.ts";
import { type BrowserFailure, Refused } from "../errors.ts";
import type { Event, Generation } from "../supervisor.ts";

export const tab = { target: "t", session: "s", frame: "main", loader: "l1" } as const;

export const site = "https://shop.example";

export const written = (...parts: ReadonlyArray<string>) => parts.join("");

export const mixed = written("Zx81kQ7mP2", "vL9rTb4WnE");

export const slashed = written("ab/cd+Ef12", "GhIj34KlMn");

export interface Exchange {
  readonly id: string;
  readonly url?: string;
  readonly method?: string;
  readonly type?: string;
  readonly session?: string;
  readonly frame?: string | undefined;
  readonly loader?: string;
  readonly at?: number;
  readonly headers?: Readonly<Record<string, string>>;
  readonly sent?: string | "omitted";
  readonly stack?: object;
  readonly redirects?: { readonly status: number; readonly headers: Readonly<Record<string, string>> };
  readonly status?: number;
  readonly answered?: Readonly<Record<string, string>>;
  readonly body?: string | Uint8Array;
  readonly size?: number;
  readonly until?: "sent" | "answered" | "failed" | "finished";
}

const json = { "content-type": "application/json" };

export const exchange = (options: Exchange): ReadonlyArray<Event> => {
  const { id, url = `${site}/api`, method = "GET", type = "Fetch", session = tab.session, loader = tab.loader, at = 1, headers = {}, sent, stack, redirects, status = 200, answered = json, body = "", until = "finished" } = options;
  const frame = "frame" in options ? options.frame : tab.frame;
  const event = (name: string, params: object): Event => ({ method: `Network.${name}`, params: { requestId: id, ...params }, sessionId: session });
  const request = {
    url,
    method,
    headers,
    ...(sent === undefined ? {} : { hasPostData: true }),
    ...(sent === undefined || sent === "omitted" ? {} : { postData: sent }),
  };
  const events = [
    event("requestWillBeSent", {
      loaderId: loader,
      request,
      wallTime: at / 1000,
      type,
      initiator: { type: "script", ...(stack === undefined ? {} : { stack }) },
      ...(frame === undefined ? {} : { frameId: frame }),
      ...(redirects === undefined ? {} : { redirectResponse: redirects }),
    }),
  ];
  if (until === "sent") return events;
  events.push(event("responseReceived", { type, response: { url, status, headers: answered }, ...(frame === undefined ? {} : { frameId: frame }) }));
  if (until === "answered") return events;
  const size = options.size ?? (typeof body === "string" ? Buffer.byteLength(body) : body.length);
  events.push(event("dataReceived", { dataLength: size }));
  events.push(until === "failed" ? event("loadingFailed", { errorText: "net::ERR_FAILED", canceled: true }) : event("loadingFinished", {}));
  return events;
};

export const navigated = (loader: string, frame: string = tab.frame): Event => ({ method: "Page.frameNavigated", params: { frame: { id: frame, loaderId: loader } }, sessionId: tab.session });

const watcher = "watcher";

const listed = (name: string, targetId: string, params: object): Event => ({ method: `Target.${name}`, params: { targetInfo: { targetId, type: "page", ...params } }, sessionId: watcher });

export const opened = (targetId: string, openerId: string = tab.target, url = ""): Event => listed("targetCreated", targetId, { url, openerId });

export const alone = (targetId: string, url: string = site): Event => listed("targetCreated", targetId, { url });

export const shared = (targetId: string): Event => listed("targetCreated", targetId, { type: "shared_worker", url: `${site}/shared.js` });

export const gone = (targetId: string): Event => ({ method: "Target.targetDestroyed", params: { targetId }, sessionId: watcher });

export const windowOpened = { method: "Page.windowOpen", params: { url: site }, sessionId: tab.session } as const satisfies Event;

export const requested = (disposition: string, url: string = site, sessionId: string = tab.session): Event => ({ method: "Page.frameRequestedNavigation", params: { frameId: tab.frame, reason: "anchorClick", url, disposition }, sessionId });

export interface Feed {
  readonly earlier: Array<Event>;
  readonly replies: Map<string, Effect.Effect<object, BrowserFailure>>;
  readonly loses: Set<string>;
  readonly generation: Pick<Generation, "call" | "events" | "ended">;
  readonly publish: (events: ReadonlyArray<Event>) => Effect.Effect<void>;
  readonly answer: (id: string, body: string | Uint8Array | Effect.Effect<never>) => void;
  readonly calls: Array<{ readonly method: string; readonly params: object | undefined; readonly sessionId: string | undefined }>;
}

export const makeFeed = (ended: Generation["ended"] = Effect.never) =>
  Effect.gen(function* () {
    const events = yield* PubSub.unbounded<Event>();
    const bodies = new Map<string, string | Uint8Array | Effect.Effect<never>>();
    const calls: Feed["calls"] = [];
    const earlier: Feed["earlier"] = [listed("targetCreated", tab.target, { url: site }), listed("targetCreated", "other", { url: "" })];
    const replies: Feed["replies"] = new Map();
    const loses: Feed["loses"] = new Set();
    const documents = new Map<string, { id: string; loaderId: string; url: string }>([[tab.session, { id: tab.frame, loaderId: tab.loader, url: site }]]);
    const targets = new Map<string, { readonly targetId: string; readonly type: string; readonly parentFrameId: string }>();
    const follows = ({ method, params, sessionId, skipped }: Event) => {
      if (skipped === true) return;
      if (method === "Page.frameNavigated") {
        const { id, loaderId } = Reflect.get(Object(params), "frame");
        const shown = documents.get(sessionId ?? "");
        if (shown?.id === id) documents.set(sessionId ?? "", { id, loaderId, url: site });
      }
      if (method === "Target.detachedFromTarget") targets.delete(String(Reflect.get(Object(params), "sessionId")));
      if (method === "Target.attachedToTarget") {
        const { sessionId: joined, waitingForDebugger, targetInfo } = Object(params);
        targets.set(joined, { targetId: targetInfo.targetId ?? joined, type: targetInfo.type, parentFrameId: documents.get(sessionId ?? "")?.id ?? "" });
        documents.set(joined, { id: targetInfo.targetId ?? joined, loaderId: `first of ${joined}`, url: waitingForDebugger === true ? "" : site });
      }
    };
    const publishAll = (list: ReadonlyArray<Event>) =>
      Effect.suspend(() => {
        list.forEach(follows);
        return PubSub.publishAll(events, list.filter(({ method }) => !loses.has(method)));
      });
    const usual: { readonly [method: string]: object } = {
      "Target.attachToBrowserTarget": { sessionId: watcher },
      "Target.attachToTarget": { sessionId: tab.session },
      "Network.getRequestPostData": { postData: "", base64Encoded: false },
    };
    return {
      calls,
      earlier,
      replies,
      loses,
      answer: (id, body) => void bodies.set(id, body),
      publish: (list) => Effect.asVoid(publishAll(list)),
      generation: {
        ended,
        events: PubSub.subscribe(events),
        call: (method, params, sessionId) =>
          Effect.suspend(() => {
            calls.push({ method, params, sessionId });
            const special = replies.get(`${method} ${sessionId ?? String(Reflect.get(params ?? {}, "targetId"))}`);
            if (special !== undefined) return special;
            if (method === "Target.attachToTarget") targets.clear();
            if (method === "Target.setDiscoverTargets") return Effect.as(publishAll(earlier), {});
            if (method === "Target.attachToTarget" && Reflect.get(params ?? {}, "targetId") !== tab.target) return Effect.succeed({ sessionId: `session of ${Reflect.get(params ?? {}, "targetId")}` });
            if (method === "Target.getTargets") return Effect.succeed({ targetInfos: [...targets.values()] });
            if (method === "Page.getFrameTree") return Effect.succeed({ frameTree: { frame: documents.get(sessionId ?? "") ?? { id: String(sessionId).replace("session of ", ""), loaderId: `first of ${sessionId}`, url: site } } });
            if (method !== "Network.getResponseBody") return Effect.succeed(usual[method] ?? {});
            const body = bodies.get(String(Reflect.get(params ?? {}, "requestId")));
            if (body === undefined) return Effect.fail(new Refused({ method, detail: "No data found for resource with given identifier" }));
            if (Effect.isEffect(body)) return body;
            return Effect.succeed(typeof body === "string" ? { body, base64Encoded: false } : { body: Buffer.from(body).toString("base64"), base64Encoded: true });
          }),
      },
    } satisfies Feed as Feed;
  });

export interface Taken {
  readonly requests: ReadonlyArray<Observation>;
  readonly observed: Observed | undefined;
  readonly receipt: Receipt;
}

export type Setup = Partial<Omit<RecorderOptions<never>, "generation" | "sink">> & { readonly action?: Partial<ActionSeen>; readonly holds?: ReadonlyArray<string> };

export const recordingOn = <A>(feed: Feed, { action: _, holds = [], ...options }: Setup, during: (recorder: Recorder<never>, taken: Pick<Taken, "requests"> & { observed: Observed | undefined }) => Effect.Effect<A>): Effect.Effect<A> =>
  Effect.gen(function* () {
    const requests: Array<Observation> = [];
    const taken: Pick<Taken, "requests"> & { observed: Observed | undefined } = { requests, observed: undefined };
    const recorder = yield* Effect.orDie(
      record<never>({
        generation: feed.generation,
        target: tab.target,
        navigates: false,
        typed: [],
        required: ["accounts"],
        marks: makeMarks("s"),
        custodians: Effect.succeed([memoryCustodian("accounts", holds.map((value) => ({ value, identified: true })))]),
        ...options,
        sink: {
          request: (observation) => Effect.sync(() => void requests.push(observation)),
          observed: (last) =>
            Effect.sync(() => {
              taken.observed = last;
            }),
          stopped: Effect.never,
        },
      }),
    );
    return yield* during(recorder, taken);
  }).pipe(Effect.scoped);

export const recordedOn = (feed: Feed, setup: Setup, during: (recorder: Recorder<never>) => Effect.Effect<unknown>): Effect.Effect<Taken> =>
  recordingOn(feed, setup, (recorder, taken) =>
    Effect.gen(function* () {
      yield* during(recorder);
      const receipt = yield* recorder.end({ startedAt: 0, listeners: [], ...setup.action });
      return { ...taken, receipt };
    }),
  );

export const recorded = (setup: Setup, exchanges: ReadonlyArray<Exchange | Event>): Promise<Taken> =>
  Effect.runPromise(
    Effect.gen(function* () {
      const feed = yield* makeFeed();
      const events = exchanges.flatMap((item) => {
        if (!("id" in item)) return [item];
        if (item.body !== undefined) feed.answer(item.id, item.body);
        return exchange(item);
      });
      return yield* recordedOn(feed, setup, () => feed.publish(events));
    }),
  );
