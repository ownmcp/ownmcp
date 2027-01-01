import { Schema } from "effect";
import type { Event } from "../supervisor.ts";

const Sent = Schema.Struct({ requestId: Schema.String, loaderId: Schema.String, type: Schema.String, request: Schema.Struct({ url: Schema.String }) });
const Answered = Schema.Struct({ requestId: Schema.String, loaderId: Schema.String, frameId: Schema.optionalKey(Schema.String), type: Schema.String, response: Schema.Struct({ url: Schema.String, status: Schema.Number, headers: Schema.Record(Schema.String, Schema.String) }) });
const Ended = Schema.Struct({ requestId: Schema.String, canceled: Schema.optionalKey(Schema.Boolean) });

const isSent = Schema.is(Sent);
const isAnswered = Schema.is(Answered);
const isEnded = Schema.is(Ended);

export type Answer = { readonly status: number; readonly headers: Readonly<Record<string, string>> };

export type Refusal = Answer & { readonly landing: string };

const cards: ReadonlySet<string> = new Set(["XHR", "Fetch"]);

const throttling: ReadonlySet<number> = new Set([429, 999]);

const isOfEvents = (contentType = "") => contentType.toLowerCase().startsWith("text/event-stream");

const sameOrigin = (url: string, origin: string) => URL.parse(url)?.origin === origin;

export type Activity = {
  readonly hears: (event: Event) => void;
  readonly answered: (loaderId: string) => boolean;
  readonly busy: (loaderId: string, streams?: ReadonlyArray<string>) => boolean;
  readonly failed: (loaderId: string) => boolean;
  readonly refusal: (loaderId: string) => Refusal | undefined;
  readonly replies: (loaderId: string) => ReadonlyArray<string>;
};

export const activityOf = (sessionId: string, frameId: string, origin: string): Activity => {
  const documents = new Map<string, string>();
  const waiting = new Map<string, { readonly loaderId: string; readonly path?: string }>();
  const refusals = new Map<string, Answer>();
  const own = new Map<string, string>();
  const scripts = new Map<string, string>();
  const failures = new Set<string>();
  const finished = new Set<string>();
  return {
    hears: ({ method, params, sessionId: from }) => {
      if (from !== sessionId) return;
      if (method === "Network.requestWillBeSent" && isSent(params)) {
        const { requestId, loaderId, type, request } = params;
        const isOwn = sameOrigin(request.url, origin);
        const card = cards.has(type) && isOwn;
        if (card || type === "Script") waiting.set(requestId, { loaderId });
        if (card) own.set(requestId, loaderId);
        if (type === "Script" && isOwn) scripts.set(requestId, loaderId);
      }
      if (method === "Network.responseReceived" && isAnswered(params)) {
        const { requestId, loaderId, type, response } = params;
        const answer = { status: response.status, headers: Object.fromEntries(Object.entries(response.headers).map(([name, value]) => [name.toLowerCase(), value])) };
        if (type === "Document" && params.frameId === frameId) {
          documents.set(loaderId, response.url);
          own.set(requestId, loaderId);
          if (answer.status < 200 || answer.status >= 300) refusals.set(loaderId, answer);
        }
        if (own.has(requestId) && throttling.has(response.status) && !refusals.has(loaderId)) refusals.set(loaderId, answer);
        if (type !== "Document" && (own.has(requestId) || scripts.has(requestId)) && response.status >= 400) failures.add(loaderId);
        if (isOfEvents(answer.headers["content-type"])) waiting.delete(requestId);
        else if (waiting.has(requestId)) waiting.set(requestId, { loaderId, path: URL.parse(response.url)?.pathname ?? "" });
      }
      if ((method === "Network.loadingFinished" || method === "Network.loadingFailed") && isEnded(params)) {
        const { requestId, canceled } = params;
        const loaderId = own.get(requestId) ?? scripts.get(requestId);
        if (method === "Network.loadingFinished") finished.add(requestId);
        else if (loaderId !== undefined && canceled !== true) failures.add(loaderId);
        waiting.delete(requestId);
      }
    },
    answered: (loaderId) => documents.has(loaderId),
    busy: (loaderId, streams = []) => [...waiting.values()].some((request) => request.loaderId === loaderId && (request.path === undefined || !streams.includes(request.path))),
    failed: (loaderId) => failures.has(loaderId),
    refusal: (loaderId) => {
      const answer = refusals.get(loaderId);
      return answer === undefined ? undefined : { ...answer, landing: documents.get(loaderId) ?? "" };
    },
    replies: (loaderId) => [...own].flatMap(([requestId, loader]) => (loader === loaderId && finished.has(requestId) ? [requestId] : [])),
  };
};
