import { landsOn, type Page } from "@ownmcp.dev/format/page";
import { Schema } from "effect";
import type { Event } from "../supervisor.ts";

const Sent = Schema.Struct({ requestId: Schema.String, loaderId: Schema.String, frameId: Schema.optionalKey(Schema.String), type: Schema.String, request: Schema.Struct({ url: Schema.String, method: Schema.String, hasPostData: Schema.optionalKey(Schema.Boolean), postData: Schema.optionalKey(Schema.String) }) });
const Answered = Schema.Struct({ requestId: Schema.String, loaderId: Schema.String, frameId: Schema.optionalKey(Schema.String), type: Schema.String, response: Schema.Struct({ url: Schema.String, status: Schema.Number, headers: Schema.Record(Schema.String, Schema.String) }) });
const Ended = Schema.Struct({ requestId: Schema.String, canceled: Schema.optionalKey(Schema.Boolean) });

const isSent = Schema.is(Sent);
const isAnswered = Schema.is(Answered);
const isEnded = Schema.is(Ended);

export type Answer = { readonly status: number; readonly headers: Readonly<Record<string, string>> };

export type Refusal = Answer & { readonly landing: string };

const cards: ReadonlySet<string> = new Set(["EventSource", "Fetch", "XHR"]);

const answersWithin = 3_000;

const renewedWithin = 1_000;

const throttling: ReadonlySet<number> = new Set([429, 999]);

const sameOrigin = (url: string, origin: string) => URL.parse(url)?.origin === origin;

export type Activity = {
  readonly hears: (event: Event, now: number) => void;
  readonly answered: (loaderId: string) => boolean;
  readonly busy: (loaderId: string, needed: Page["needed"]) => boolean;
  readonly asking: (loaderId: string, needed: Page["needed"], now: number) => boolean;
  readonly failed: (loaderId: string, needed: Page["needed"]) => boolean;
  readonly unanswered: (needed: Page["needed"], passed: ReadonlySet<string>, loaderId?: string) => boolean;
  readonly begun: (loaderId: string, needed: Page["needed"], passed: ReadonlySet<string>) => Begun;
  readonly changes: () => ReadonlySet<string>;
  readonly renewals: (held: ReadonlySet<string>) => ReadonlySet<string>;
  readonly refusal: (loaderId: string) => Refusal | undefined;
  readonly replies: (loaderId: string) => ReadonlyArray<string>;
};

type Begun = { readonly all: number; readonly firsts: number };

type Change = { readonly asks: string | undefined; readonly from: number; answered?: number; ended?: number };

type Request = { readonly loaderId: string; readonly address: string; readonly isGet: boolean; readonly type: string };

const addressOf = (url: string) => url.replace(/#.*$/su, "");

const asksOf = ({ url, method, hasPostData, postData }: (typeof Sent.Type)["request"]) => (hasPostData === true && postData === undefined ? undefined : [method, addressOf(url), postData ?? ""].join("\n").replaceAll(/\d+/gu, "0"));

export const activityOf = (sessionId: string, frameId: string, origin: string): Activity => {
  const documents = new Map<string, string>();
  const waiting = new Map<string, Request>();
  const unanswered = new Map<string, Request>();
  const asked = new Map<string, Request>();
  const changed = new Map<string, Change>();
  const refusals = new Map<string, Answer>();
  const own = new Map<string, string>();
  const counted = new Map<string, Request>();
  const failures = new Map<string, Request>();
  const delivered = new Set<string>();
  const sourceOf = ({ loaderId, address }: Request) => `${loaderId} ${URL.parse(address)?.origin}`;
  const finished = new Set<string>();
  const answeredAt = new Map<string, number>();
  const known = new Set<string>();
  const firsts = new Set<string>();
  const brings = ({ address }: Pick<Request, "address">, needed: NonNullable<Page["needed"]>) => landsOn({ landing: needed }, address, URL.parse(address)?.pathname ?? "");
  const holds = (loaderId: string, needed: Page["needed"]) => (request: Request) => request.loaderId === loaderId && (needed === undefined || request.type === "Script" || brings(request, needed));
  const isMissed = (needed: Page["needed"], passed: ReadonlySet<string>, loaderId?: string) => ([requestId, request]: readonly [string, Request]) =>
    (request.isGet || !passed.has(requestId)) && (loaderId === undefined || request.loaderId === loaderId) && (needed === undefined || !request.isGet || request.type === "Document" || (sameOrigin(request.address, origin) && brings(request, needed)));
  return {
    hears: ({ method, params, sessionId: from }, now) => {
      if (from !== sessionId) return;
      if (method === "Network.requestWillBeSent" && isSent(params)) {
        const { requestId, loaderId, type, request } = params;
        const asks = asksOf(request);
        if (asks === undefined || !known.has(asks)) firsts.add(requestId);
        if (asks !== undefined) known.add(asks);
        const card = cards.has(type) && sameOrigin(request.url, origin);
        if (card || type === "Script") {
          const sent = counted.get(requestId) ?? { loaderId, address: addressOf(request.url), isGet: request.method === "GET", type };
          waiting.set(requestId, sent);
          counted.set(requestId, sent);
        }
        if (card) own.set(requestId, loaderId);
        if (cards.has(type) || (type === "Document" && params.frameId === frameId)) {
          const sent = asked.get(requestId) ?? { loaderId, address: addressOf(request.url), isGet: request.method === "GET", type };
          unanswered.set(requestId, sent);
          asked.set(requestId, sent);
          if (!sent.isGet && !changed.has(requestId)) changed.set(requestId, { asks, from: now });
        }
      }
      if (method === "Network.responseReceived" && isAnswered(params)) {
        const { requestId, loaderId, type, response } = params;
        const change = changed.get(requestId);
        if (change !== undefined) change.answered = now;
        unanswered.delete(requestId);
        answeredAt.set(requestId, type === "EventSource" ? Number.NEGATIVE_INFINITY : now);
        const answer = { status: response.status, headers: Object.fromEntries(Object.entries(response.headers).map(([name, value]) => [name.toLowerCase(), value])) };
        if (type === "Document" && params.frameId === frameId) {
          documents.set(loaderId, response.url);
          own.set(requestId, loaderId);
          counted.set(requestId, { loaderId, address: addressOf(response.url), isGet: true, type });
          if (answer.status < 200 || answer.status >= 300) refusals.set(loaderId, answer);
        }
        if (own.has(requestId) && throttling.has(response.status) && !refusals.has(loaderId)) refusals.set(loaderId, answer);
        const request = counted.get(requestId);
        if (request !== undefined && response.status >= 400) failures.set(requestId, request);
      }
      if ((method === "Network.loadingFinished" || method === "Network.loadingFailed") && isEnded(params)) {
        const { requestId, canceled } = params;
        const request = counted.get(requestId);
        const change = changed.get(requestId);
        if (change !== undefined) change.ended = now;
        waiting.delete(requestId);
        unanswered.delete(requestId);
        if (method === "Network.loadingFinished") finished.add(requestId);
        if (request === undefined) return;
        if (method === "Network.loadingFailed") {
          if (canceled !== true) failures.set(requestId, request);
        } else if (!failures.has(requestId)) {
          delivered.add(sourceOf(request));
          for (const [id, { loaderId, address, isGet }] of failures) if (request.isGet && isGet && loaderId === request.loaderId && address === request.address) failures.delete(id);
        }
      }
    },
    answered: (loaderId) => documents.has(loaderId),
    busy: (loaderId, needed) => [...waiting.values()].some(holds(loaderId, needed)),
    asking: (loaderId, needed, now) => [...waiting].some(([requestId, request]) => now - (answeredAt.get(requestId) ?? now) <= answersWithin && holds(loaderId, needed)(request)),
    failed: (loaderId, needed) => [...failures.values()].some((request) => request.loaderId === loaderId && (needed === undefined ? sameOrigin(request.address, origin) || delivered.has(sourceOf(request)) : request.type !== "Script" && brings(request, needed))),
    changes: () => new Set([...unanswered].flatMap(([requestId, { isGet }]) => (isGet ? [] : [requestId]))),
    unanswered: (needed, passed, loaderId) => [...unanswered].some(isMissed(needed, passed, loaderId)),
    begun: (loaderId, needed, passed) => {
      const requests = new Set([...[...counted].filter(([, request]) => holds(loaderId, needed)(request)), ...[...asked].filter(isMissed(needed, passed, loaderId))].map(([requestId]) => requestId));
      return { all: requests.size, firsts: [...requests].filter((requestId) => firsts.has(requestId)).length };
    },
    renewals: (held) => {
      const passed = new Set(held);
      const over = new Set<string>();
      for (const [requestId, { asks, from }] of changed) {
        const before = passed.has(requestId) ? undefined : [...passed].find((id) => {
          const { ended, answered = ended, asks: own } = changed.get(id) ?? {};
          return !over.has(id) && asks !== undefined && own === asks && answered !== undefined && answered <= from && from - (ended ?? from) <= renewedWithin;
        });
        if (before === undefined) continue;
        over.add(before);
        passed.add(requestId);
      }
      return passed;
    },
    refusal: (loaderId) => {
      const answer = refusals.get(loaderId);
      return answer === undefined ? undefined : { ...answer, landing: documents.get(loaderId) ?? "" };
    },
    replies: (loaderId) => [...own].flatMap(([requestId, loader]) => (loader === loaderId && finished.has(requestId) ? [requestId] : [])),
  };
};
