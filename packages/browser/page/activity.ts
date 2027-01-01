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

const cards: ReadonlySet<string> = new Set(["EventSource", "Fetch", "XHR"]);

const throttling: ReadonlySet<number> = new Set([429, 999]);

const sameOrigin = (url: string, origin: string) => URL.parse(url)?.origin === origin;

export type Activity = {
  readonly hears: (event: Event) => void;
  readonly answered: (loaderId: string) => boolean;
  readonly busy: (loaderId: string, unneeded?: ReadonlyArray<string>) => boolean;
  readonly failed: (loaderId: string, unneeded?: ReadonlyArray<string>) => boolean;
  readonly refusal: (loaderId: string) => Refusal | undefined;
  readonly replies: (loaderId: string) => ReadonlyArray<string>;
};

type Request = { readonly loaderId: string; readonly address: string };

const addressOf = (url: string) => url.replace(/#.*$/su, "");

export const activityOf = (sessionId: string, frameId: string, origin: string): Activity => {
  const documents = new Map<string, string>();
  const waiting = new Map<string, Request>();
  const refusals = new Map<string, Answer>();
  const own = new Map<string, string>();
  const counted = new Map<string, Request>();
  const errors = new Set<string>();
  const failures = new Map<string, Set<string>>();
  const delivered = new Set<string>();
  const sourceOf = ({ loaderId, address }: Request) => `${loaderId} ${URL.parse(address)?.origin}`;
  const finished = new Set<string>();
  const failuresOf = (loaderId: string) => failures.get(loaderId) ?? failures.set(loaderId, new Set()).get(loaderId);
  const counts = (requests: Iterable<Request>, loaderId: string, unneeded: ReadonlyArray<string>) => [...requests].some((request) => request.loaderId === loaderId && !unneeded.includes(URL.parse(request.address)?.pathname ?? ""));
  return {
    hears: ({ method, params, sessionId: from }) => {
      if (from !== sessionId) return;
      if (method === "Network.requestWillBeSent" && isSent(params)) {
        const { requestId, loaderId, type, request } = params;
        const card = cards.has(type) && sameOrigin(request.url, origin);
        if (card || type === "Script") {
          const sent = { loaderId, address: addressOf(request.url) };
          waiting.set(requestId, sent);
          counted.set(requestId, sent);
        }
        if (card) own.set(requestId, loaderId);
      }
      if (method === "Network.responseReceived" && isAnswered(params)) {
        const { requestId, loaderId, type, response } = params;
        const answer = { status: response.status, headers: Object.fromEntries(Object.entries(response.headers).map(([name, value]) => [name.toLowerCase(), value])) };
        if (type === "Document" && params.frameId === frameId) {
          documents.set(loaderId, response.url);
          own.set(requestId, loaderId);
          counted.set(requestId, { loaderId, address: addressOf(response.url) });
          if (answer.status < 200 || answer.status >= 300) refusals.set(loaderId, answer);
        }
        if (own.has(requestId) && throttling.has(response.status) && !refusals.has(loaderId)) refusals.set(loaderId, answer);
        const request = counted.get(requestId);
        if (request !== undefined && response.status >= 400) {
          errors.add(requestId);
          failuresOf(loaderId)?.add(request.address);
        }
      }
      if ((method === "Network.loadingFinished" || method === "Network.loadingFailed") && isEnded(params)) {
        const { requestId, canceled } = params;
        const request = counted.get(requestId);
        waiting.delete(requestId);
        if (method === "Network.loadingFinished") finished.add(requestId);
        if (request === undefined || errors.has(requestId)) return;
        if (method === "Network.loadingFinished") {
          failuresOf(request.loaderId)?.delete(request.address);
          delivered.add(sourceOf(request));
        } else if (canceled !== true) failuresOf(request.loaderId)?.add(request.address);
      }
    },
    answered: (loaderId) => documents.has(loaderId),
    busy: (loaderId, unneeded = []) => counts(waiting.values(), loaderId, unneeded),
    failed: (loaderId, unneeded = []) => {
      const failed = [...(failures.get(loaderId) ?? [])].map((address) => ({ loaderId, address }));
      return counts(failed.filter((request) => sameOrigin(request.address, origin) || delivered.has(sourceOf(request))), loaderId, unneeded);
    },
    refusal: (loaderId) => {
      const answer = refusals.get(loaderId);
      return answer === undefined ? undefined : { ...answer, landing: documents.get(loaderId) ?? "" };
    },
    replies: (loaderId) => [...own].flatMap(([requestId, loader]) => (loader === loaderId && finished.has(requestId) ? [requestId] : [])),
  };
};
