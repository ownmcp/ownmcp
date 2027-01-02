import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createProbe } from "node:net";
import type { Duplex } from "node:stream";
import { text } from "node:stream/consumers";
import * as BunHttpServer from "@effect/platform-bun/BunHttpServer";
import { Clock, Context, Data, Duration, Effect, Exit, FiberSet, Layer, Option, Schema, Scope, Stream } from "effect";
import { Cookies, HttpEffect, HttpRouter, HttpServer, HttpServerError, HttpServerRequest, HttpServerResponse } from "effect/http";
import { selfSigned } from "./certificate.ts";
import { type Entry, type Feed, makeFeed } from "./feed.ts";
import { type Gateway, makeGateway } from "./gateway.ts";
import type { Ports } from "./ports.ts";
import { checkPage, codePage, crossingsPage, crossingsQuery, deskHeader, deskValue, harboursPage, memberCookie, messagesPage, parcelsPage, picturePage, savedPage, signInPage, unknownConversation, writePage } from "./board-page.ts";
import { type Board, makeBoard } from "./board.ts";
import { noiseOf, noiseParts } from "./noise.ts";
import { boat, tree } from "./picture.ts";
import { type Applying, makeApplying } from "./applying.ts";
import { type Changing, makeChanging } from "./changing.ts";
import { reading, refusedByNode } from "./reading.ts";
import { isRetryAfterForm, retryAfter } from "./retry-after.ts";
import { isHandshake, openSocket, refuse } from "./socket.ts";
import {
  type AccountId,
  accounts,
  applies,
  type Arrival,
  type ArrivedAt,
  type Conversation,
  type Counter,
  counters,
  type Counts,
  type HeldOperation,
  type Hold,
  type LimitForm,
  type Logged,
  makeStateWith,
  type Message,
  type Operation,
  otherAccount,
  type Outcome,
  pageSizes,
  type Receipt,
  type Reply,
  sessionCookie,
  writeRetryAfter,
  type OriginName,
  type Side,
  type State,
  type StreamEnds,
  type WriteOperation,
} from "./state.ts";
import { openStream } from "./stream.ts";
import { lacksVersion, mixedId, siteVersion, strictType, versionHeader } from "./strict.ts";
import { askedTooOften, checkCookie, codeButton, codeHeader, lateSignIn, liveMessages, morePosts, movingButton, newTabLink, oneTimeCode, personCheck, postList, signInElsewhere } from "./unsteady.ts";

export type { FeedEvent, Gap, LiveConnection, LiveRoute, NewEvent, Place } from "./feed.ts";
export { botTokens, gatewayEvent } from "./gateway.ts";
export { streamEvent } from "./stream.ts";
export { siteVersion, versionHeader } from "./strict.ts";
export { type Card, entries, type Entry, type Link } from "./entries.ts";
export type { Application, Applied } from "./applying.ts";
export type { Call, CallCounts, Changed, Delivered, Relation, Turn } from "./changing.ts";
export type { Added, Comment, Press, SignOut } from "./board.ts";
export { type WayToLeave, waysToLeave } from "./reading.ts";
export type { AccountId, Arrival, Counts, HeldOperation, Hold, LimitForm, Logged, Message, Operation, OriginName, Reply, Sent, Side, StreamEnds, WriteOperation } from "./state.ts";
export { type RetryAfterForm, retryAfterForms, retryAfterSeconds } from "./retry-after.ts";
export { sessionCookie } from "./state.ts";

export const csrfCookie = "csrf";
export const csrfHeader = "x-csrf-token";
export const accountHeader = "x-account";
export const streamChunk = 65_536;
export const streamChunks = 128;
const listEpoch = 1;

export { fixedPorts } from "./ports.ts";

export interface CsrfOptions {
  readonly quoted?: boolean;
  readonly escaped?: boolean;
  readonly rotating?: boolean;
  readonly httpOnly?: boolean;
}

export interface SiteOptions {
  readonly ports?: Ports;
  readonly csrf?: CsrfOptions;
  readonly https?: boolean;
  readonly strict?: boolean;
  readonly board?: boolean;
}

export interface Secure {
  readonly origin: string;
  readonly pin: string;
}

export class PortHeld extends Data.TaggedError("PortHeld")<{ readonly port: number }> {}

export class FixtureSite extends Context.Service<
  FixtureSite,
  {
    readonly origin: string;
    readonly secondOrigin: string;
    readonly transportOrigin: string;
    readonly secure: Secure | undefined;
    readonly count: (operation: Operation) => Effect.Effect<Counts>;
    readonly requestsAt: (server: OriginName, operation: Operation) => Effect.Effect<number>;
    readonly requestsOf: (account: AccountId) => Effect.Effect<number>;
    readonly secondOriginRequests: Effect.Effect<number>;
    readonly secondOriginPaths: Effect.Effect<readonly string[]>;
    readonly requests: Effect.Effect<readonly Logged[]>;
    readonly arrivals: Effect.Effect<readonly Arrival[]>;
    readonly clearArrivals: Effect.Effect<void>;
    readonly streamEnds: Effect.Effect<StreamEnds>;
    readonly hold: (operation: HeldOperation, side: Side) => Effect.Effect<Hold>;
    readonly stall: (name: string) => Effect.Effect<Hold>;
    readonly reply: (operation: WriteOperation, replies: readonly Reply[]) => Effect.Effect<void>;
    readonly misdirect: (requests: number) => Effect.Effect<void>;
    readonly dropReply: Effect.Effect<void>;
    readonly dropReplyAndSwitch: (account: AccountId | undefined) => Effect.Effect<void>;
    readonly limitRepeats: (retryAfter: string) => Effect.Effect<void>;
    readonly slowDown: (by: Duration.Input) => Effect.Effect<void>;
    readonly limit: (lasting: Duration.Input, form: LimitForm) => Effect.Effect<void>;
    readonly sendSignedOutAway: Effect.Effect<void>;
    readonly stop: Effect.Effect<void>;
    readonly start: Effect.Effect<void>;
    readonly messages: (account: AccountId, conversationId: string) => Effect.Effect<readonly Message[]>;
    readonly add: Board["add"];
    readonly board: Board["directions"];
    readonly applied: Applying["applied"];
    readonly changing: Changing["directions"];
    readonly live: Feed["directions"] & Gateway["directions"];
  }
>()("@ownmcp.dev/fixture-site/FixtureSite") {}

const hostname = "127.0.0.1";
const quiet = { disableLogger: true, disableListenLog: true } as const;
const cacheable = { "cache-control": "private, max-age=600" };
const uncached = { "cache-control": "no-store" };

type Answer = HttpServerResponse.HttpServerResponse;
type CookieJar = Readonly<Record<string, string>>;

const failure = (status: number, error: string) => HttpServerResponse.jsonUnsafe({ error }, { status });

const document = (title: string, body: string) =>
  HttpServerResponse.html(`<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title}</title></head><body>${body}</body></html>`);

const workerScript = `self.addEventListener("install", (event) => event.waitUntil(self.skipWaiting()));
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));
self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== "GET" || !url.pathname.startsWith("/api/")) return;
  event.respondWith(new Response(JSON.stringify({ servedBy: "service-worker", path: url.pathname }), { headers: { "content-type": "application/json", "x-served-by": "service-worker" } }));
});
`;

const SignIn = Schema.fromJsonString(Schema.Struct({ account: Schema.Literals(Object.keys(accounts) as AccountId[]) }));
const WriteBody = Schema.fromJsonString(Schema.Struct({ text: Schema.String, token: Schema.optionalKey(Schema.String) }));
const Search = Schema.fromJsonString(Schema.Struct({ with: Schema.String }));
const decodeSignIn = Schema.decodeUnknownOption(SignIn);
const decodeWrite = Schema.decodeUnknownOption(WriteBody);
const decodeSearch = Schema.decodeUnknownOption(Search);

const withSetCookies = (response: Answer, cookies: ReadonlyArray<string>) => {
  if (cookies.length === 0) return response;
  const web = HttpServerResponse.toWeb(response);
  const headers = new Headers(web.headers);
  for (const cookie of cookies) headers.append("set-cookie", cookie);
  return HttpServerResponse.raw(new globalThis.Response(web.body, { status: web.status, headers }));
};

const csrfText = (csrf: CsrfOptions, value: string) => (csrf.escaped === true ? `${value}%2B` : value);

const csrfSetCookie = (csrf: CsrfOptions, value: string) => {
  const text = csrfText(csrf, value);
  return `${csrfCookie}=${csrf.quoted === true ? `"${text}"` : text}; Path=/; SameSite=Lax${csrf.httpOnly === true ? "; HttpOnly" : ""}`;
};

const located = (request: HttpServerRequest.HttpServerRequest) => Option.getOrElse(HttpServerRequest.toURL(request), () => new URL(request.url, `http://${hostname}`));

const count = (value: string | null, fallback: number, maximum: number) => {
  if (value === null) return fallback;
  const parsed = Number(value);
  return /^(?:0|[1-9]\d*)$/u.test(value) && parsed <= maximum ? parsed : undefined;
};

const conversationView = ({ id, title, legacyId, messages }: Conversation) => ({ id, title, ...(legacyId === undefined ? {} : { legacyId }), messages });

const accountView = (state: State, account: AccountId) => ({ account: { id: state.idOf(account), name: accounts[account] } });

const identity = (state: State) => (account: AccountId) => Effect.succeed(HttpServerResponse.jsonUnsafe(accountView(state, account)));

const receiptView = (state: State, receipt: Receipt) => ({ ...receipt, account: state.idOf(receipt.account) });

const signedIn = <R>(state: State, cookies: CookieJar, use: (account: AccountId) => Effect.Effect<Answer, never, R>) =>
  Effect.flatMap(state.session(cookies[sessionCookie]), (session) => (Option.isNone(session) ? Effect.succeed(failure(401, "signed-out")) : use(session.value.account)));

const owned = (state: State, account: AccountId, id: string, use: (conversation: Conversation) => Answer) =>
  Effect.map(state.conversation(account, id), (conversation) => (Option.isNone(conversation) ? failure(404, "not-found") : use(conversation.value)));

const signInWith = (state: State, csrf: CsrfOptions, body: string) =>
  Effect.gen(function* () {
    const decoded = decodeSignIn(body);
    if (Option.isNone(decoded)) return failure(400, "unknown-account");
    const { id, session } = yield* state.signIn(decoded.value.account);
    return withSetCookies(HttpServerResponse.jsonUnsafe(accountView(state, session.account)), [
      `${sessionCookie}=${id}; Path=/; HttpOnly; SameSite=Lax`,
      csrfSetCookie(csrf, session.csrf),
    ]);
  });

const conversationRead = (state: State, cookies: CookieJar, id: string) =>
  signedIn(state, cookies, (account) => owned(state, account, id, (conversation) => HttpServerResponse.jsonUnsafe({ account: state.idOf(account), conversation: conversationView(conversation) }, { headers: uncached })));

const composeRead = (state: State, cookies: CookieJar, { searchParams }: URL) =>
  signedIn(state, cookies, (account) =>
    Effect.flatMap(Effect.andThen(state.pass("compose", "before"), searchParams.has("person") ? state.conversationWith(account, searchParams.get("person") ?? "") : state.conversation(account, searchParams.get("conversation") ?? "")), (conversation) =>
      Option.isNone(conversation)
        ? Effect.succeed(failure(404, "not-found"))
        : Effect.map(state.issueToken(account, conversation.value.id), (token) => HttpServerResponse.jsonUnsafe({ account: state.idOf(account), token }, { headers: uncached })),
    ),
  );

const receiptRead = (state: State, cookies: CookieJar, id: string) =>
  signedIn(state, cookies, (account) => Effect.map(state.receipt(account, id), (receipt) => (Option.isNone(receipt) ? failure(404, "not-found") : HttpServerResponse.jsonUnsafe(receiptView(state, receipt.value)))));

const conversationList = (state: State, cookies: CookieJar, url: URL) =>
  signedIn(state, cookies, (account) =>
    Effect.map(state.conversations(account), (found) => {
      const size = count(url.searchParams.get("limit"), pageSizes[account], 50);
      const start = count(url.searchParams.get("cursor"), 0, found.length);
      if (size === undefined || size === 0 || start === undefined) return failure(400, "invalid-page");
      const end = Math.min(start + size, found.length);
      const isRows = url.searchParams.get("view") === "rows";
      const items = found.slice(start, end).map(({ id, title, peer, messages }) => (isRows ? { id, peer, last: messages.at(-1)?.text ?? "" } : { id, title }));
      const last = end === found.length;
      return HttpServerResponse.jsonUnsafe({ account: { id: state.idOf(account) }, items, next: last ? null : String(end), end: last, epoch: listEpoch }, { headers: isRows ? uncached : cacheable });
    }),
  );

const messageList = (state: State, cookies: CookieJar, url: URL, id: string) =>
  signedIn(state, cookies, (account) =>
    owned(state, account, id, ({ messages }) => {
      const after = url.searchParams.get("after");
      const start = after === null ? 0 : messages.findIndex((message) => message.id === after) + 1;
      if (start === 0 && after !== null) return failure(400, "invalid-page");
      const end = Math.min(start + pageSizes[account], messages.length);
      const last = end === messages.length;
      const next = last ? null : `messages?after=${encodeURIComponent(messages[end - 1]?.id ?? "")}`;
      return HttpServerResponse.jsonUnsafe({ account: state.idOf(account), messages: messages.slice(start, end), next, end: last }, { headers: cacheable });
    }),
  );

const newestShown = 6;

const newestMessages = (state: State, cookies: CookieJar, url: URL, id: string) =>
  signedIn(state, cookies, (account) =>
    owned(state, account, id, (conversation) => {
      const before = url.searchParams.get("before");
      const end = before === null ? conversation.messages.length : conversation.messages.findIndex((message) => message.id === before);
      if (end === -1) return failure(400, "invalid-page");
      const start = Math.max(0, end - newestShown);
      const messages = conversation.messages.slice(start, end);
      return HttpServerResponse.jsonUnsafe({ account: state.idOf(account), conversation: { id: conversation.id, peer: conversation.peer }, messages, older: start === 0 ? null : (messages[0]?.id ?? null) }, { headers: uncached });
    }),
  );

const search = (state: State, cookies: CookieJar, body: string) =>
  signedIn(state, cookies, (account) => {
    const decoded = decodeSearch(body);
    if (Option.isNone(decoded)) return Effect.succeed(failure(400, "invalid-body"));
    return Effect.map(state.search(account, decoded.value.with), (found) => (Option.isNone(found) ? failure(404, "not-found") : HttpServerResponse.jsonUnsafe({ account: state.idOf(account), match: { id: found.value.id } })));
  });

const stations = [
  { id: "s-1", name: "Central" },
  { id: "s-2", name: "Harbour" },
] as const;

const openStatus = () => HttpServerResponse.jsonUnsafe({ status: "open" }, { headers: uncached });

const stationList = (state: State, cookies: CookieJar) =>
  Effect.map(state.session(cookies[sessionCookie]), (session) =>
    HttpServerResponse.jsonUnsafe({ viewer: Option.match(session, { onNone: () => "public", onSome: ({ account }) => accounts[account] }), stations }, { headers: uncached }),
  );

const navigationSignIn = (state: State) =>
  Effect.map(state.signIn("a"), ({ id }) => withSetCookies(document("Signed in", `<h1>Signed in</h1><img src="/open/seen" alt="">`), [`${sessionCookie}=${id}; Path=/; Max-Age=3600; HttpOnly; SameSite=Lax`]));

const connectPage = document(
  "Connect",
  `<p id="viewer">public</p><button onclick="open('/open/connect/popup', 'sign-in', 'popup,width=480,height=640')">Continue in a popup</button><script>
addEventListener("message", async ({ origin, data }) => {
  if (origin !== location.origin || data !== "signed-in") return;
  const { viewer } = await (await fetch("/open/stations")).json();
  document.querySelector("#viewer").textContent = viewer;
});
</script>`,
);

const connectPopup = document("Sign in", `<form action="/open/connect/finish"><button>Sign in</button></form>`);

const connectFinish = (state: State) =>
  Effect.map(state.signIn("a"), ({ id }) =>
    withSetCookies(document("Signed in", `<script>opener.postMessage("signed-in", location.origin); close();</script>`), [`${sessionCookie}=${id}; Path=/; Max-Age=3600; HttpOnly; SameSite=Lax`]),
  );

const ownPath = (to: string | null) => (to !== null && /^\/(?!\/)[\w/?=&-]*$/u.test(to) ? to : undefined);

const loginFinish = (state: State, csrf: CsrfOptions, { searchParams }: URL) =>
  Effect.gen(function* () {
    const account = searchParams.get("account") === "b" ? "b" : "a";
    const { id, session } = yield* state.signIn(account);
    const lasting = searchParams.has("lasting") ? "; Max-Age=3600" : "";
    const page = searchParams.has("popup") ? document("Signed in", `<script>opener.location.href = "/home"; close();</script>`) : HttpServerResponse.redirect(ownPath(searchParams.get("to")) ?? "/home", { status: 302 });
    return withSetCookies(page, [`${sessionCookie}=${id}; Path=/; HttpOnly; SameSite=Lax${lasting}`, csrfSetCookie(csrf, session.csrf)]);
  });

const typingPage = (strict: boolean) => document(
  "Typing",
  `<input id="search" aria-label="Search"><button onclick="step()">Count both</button><script>
const json = { "content-type": "application/json"${strict ? `, "${versionHeader}": "${siteVersion}"` : ""} };
document.querySelector("#search").addEventListener("input", ({ target: { value } }) => {
  const ask = (path, options) => fetch(path, options).then((response) => response.json());
  ask("/typing/query?lang=en&q=" + encodeURIComponent(value));
  ask("/typing/path/" + encodeURIComponent(value));
  ask("/typing/json", { method: "POST", headers: json, body: JSON.stringify({ text: value }) });
  ask("/typing/form", { method: "POST", body: new URLSearchParams({ lang: "en", q: value }) });
});
const step = () => fetch("/api/batch", { method: "POST", headers: json, body: JSON.stringify([{ raise: "counter-one" }, { raise: "counter-two" }]) });
</script>`,
);

const controlsPage = document(
  "Controls",
  `<button id="save">Save</button><button id="remove">Remove</button><button id="limited">Ask too often</button><button id="hidden" hidden>Hidden</button>
<form action="/controls/sent" method="post"><button id="submit">Submit</button></form><a id="next" href="/next">Next</a>
<input id="note" aria-label="Note"><input id="fixed" aria-label="Fixed" readonly>
<button id="far" style="display: block; margin-top: 4000px">Far away</button><script>
const raise = (counter) => (event) => event.isTrusted && fetch("/controls/" + counter, { method: "POST" }).then((response) => response.text());
for (const id of ["save", "remove", "far"]) document.querySelector("#" + id).addEventListener("click", raise("saved"));
document.querySelector("#limited").addEventListener("click", () => fetch("/controls/limited" + location.search, { method: "POST" }));
document.querySelector("#note").addEventListener("input", raise("noted"));
document.addEventListener("keydown", raise("pressed"));
</script>`,
);

const raising = (state: State, counter: Counter) => counted(state, "controls", () => Effect.map(state.raise(counter), (raised) => HttpServerResponse.jsonUnsafe({ raised }, { headers: uncached })));

const Typed = Schema.fromJsonString(Schema.Struct({ text: Schema.String }));
const decodeTyped = Schema.decodeUnknownOption(Typed);
const Batch = Schema.fromJsonString(Schema.NonEmptyArray(Schema.Struct({ raise: Schema.Literals(counters) })));
const decodeBatch = Schema.decodeUnknownOption(Batch);

const asked = (text: string | null | undefined) => (text === null || text === undefined ? failure(400, "invalid-body") : HttpServerResponse.jsonUnsafe({ asked: text, hits: [] }, { headers: uncached }));

const batched = (state: State, body: string) => {
  const batch = decodeBatch(body);
  if (Option.isNone(batch)) return Effect.succeed(failure(400, "invalid-body"));
  return Effect.map(Effect.forEach(batch.value, ({ raise }) => Effect.map(state.raise(raise), (raised) => ({ raise, raised }))), (results) => HttpServerResponse.jsonUnsafe(results, { headers: uncached }));
};

const stalledParts = {
  page: ["text/html; charset=utf-8", `<!doctype html><html lang="en"><head><title>Stalled</title></head><body><h1>Begun</h1>${" ".repeat(4096)}`, "<p>Ended</p></body></html>"],
  script: ["text/javascript", `/*${" ".repeat(4096)}*/`, "self.ended = true;"],
  events: ["text/event-stream", ": begun\n\n", "data: ended\n\n"],
  sound: ["audio/wav", "RIFF", " "],
  text: ["text/plain", "begun", "ended"],
} as const;

const decodeStalled = Schema.decodeUnknownOption(Schema.Literals(["page", "script", "events", "sound", "text"]));

const stalled = (state: State, request: HttpServerRequest.HttpServerRequest) =>
  Effect.gen(function* () {
    const { searchParams } = located(request);
    const [contentType, begins, ends] = stalledParts[Option.getOrElse(decodeStalled(searchParams.get("as")), () => "text" as const)];
    const ended = Effect.as(state.stalls(yield* pathParam("name"), searchParams.has("once")), ends);
    if (!searchParams.has("begun")) return HttpServerResponse.text(begins + (yield* ended), { contentType, headers: uncached });
    return HttpServerResponse.stream(Stream.encodeText(Stream.concat(Stream.make(begins), Stream.fromEffect(ended))), { contentType, headers: uncached });
  });

const obeyingPage = document("Obeying", `<h1>Obeying</h1><script>addEventListener("message", ({ data }) => fetch(data, { mode: "no-cors" }));</script>`);

const largest = 8 * 1024 * 1024 + 1;

const large = (bytes: number | undefined) => (bytes === undefined ? failure(400, "invalid-size") : HttpServerResponse.text("\u0001".repeat(bytes), { headers: uncached }));

const packed = (bytes: number | undefined) =>
  bytes === undefined
    ? failure(400, "invalid-size")
    : HttpServerResponse.raw(new globalThis.Response(Bun.gzipSync("\u0001".repeat(bytes)), { headers: { ...uncached, "content-type": "text/plain", "content-encoding": "gzip" } }));

const everyByte = () => HttpServerResponse.uint8Array(Uint8Array.from({ length: 256 }, (_, byte) => byte), { headers: uncached });

const strictPage = document("Strict", "<h1>Strict</h1>").pipe(HttpServerResponse.setHeader("content-security-policy", "default-src 'none'; connect-src 'none'"));

const echoed = (session: string) => HttpServerResponse.jsonUnsafe({ session, encoded: encodeURIComponent(`/${session}+`), theme: "dark", count: 1 }, { headers: { "x-echo": session } });

const sandboxedPage = document("Sandboxed", "<h1>Sandboxed</h1>").pipe(HttpServerResponse.setHeader("content-security-policy", "sandbox"));

const seen = (state: State, cookies: CookieJar) =>
  Effect.flatMap(state.session(cookies[sessionCookie]), (session) => Effect.as(Option.isSome(session) ? state.request("seen") : Effect.void, HttpServerResponse.empty({ status: 204 })));

const limitedBy = (body: unknown, after = String(writeRetryAfter)) => HttpServerResponse.jsonUnsafe(body, { status: 429, headers: { "retry-after": after } });

const outcomeResponse = (state: State, origin: string, outcome: Outcome) => {
  switch (outcome.reply) {
    case "receipt":
      return HttpServerResponse.jsonUnsafe(receiptView(state, outcome.receipt), { status: 201 });
    case "accepted": {
      const location = `${origin}/api/receipts/${outcome.receipt.messageId}`;
      return HttpServerResponse.jsonUnsafe({ status: "accepted", receipt: location }, { status: 202, headers: { location } });
    }
    case "bare-error":
      return HttpServerResponse.empty({ status: 500 });
    case "refusal":
      return HttpServerResponse.jsonUnsafe({ error: "refused", applied: false, token: outcome.token }, { status: 409 });
    case "partial":
      return HttpServerResponse.jsonUnsafe({ conversationId: outcome.receipt.conversationId }, { status: 200 });
    case "duplicate":
      return HttpServerResponse.jsonUnsafe(receiptView(state, outcome.receipt), { status: 200 });
    case "other-account":
      return HttpServerResponse.jsonUnsafe({ ...outcome.receipt, account: state.idOf(otherAccount(outcome.receipt.account)) }, { status: 201 });
    case "rate-limited":
      return limitedBy({ applied: false, token: outcome.token });
    case "rate-limited-foreign-token":
      return limitedBy({ applied: false, token: `${outcome.token}-foreign` });
    case "rate-limited-tokenless":
      return limitedBy({ applied: false });
    case "rate-limited-bare":
      return HttpServerResponse.empty({ status: 429, headers: { "retry-after": String(writeRetryAfter) } });
  }
};

type WriteInput = {
  readonly origin: string;
  readonly cookies: CookieJar;
  readonly csrf: string | undefined;
  readonly account: string | undefined;
  readonly conversation: (account: AccountId) => Effect.Effect<Option.Option<Conversation>>;
  readonly body: string;
};

const write = (state: State, csrf: CsrfOptions, operation: WriteOperation, input: WriteInput) =>
  Effect.gen(function* () {
    const sessionId = input.cookies[sessionCookie];
    const session = yield* state.session(sessionId);
    if (sessionId === undefined || Option.isNone(session)) return { response: failure(401, "signed-out"), applied: false };
    if (input.account !== undefined && input.account !== state.idOf(session.value.account)) return { response: failure(412, "account-mismatch"), applied: false };
    if (input.csrf !== csrfText(csrf, session.value.csrf)) return { response: failure(403, "csrf"), applied: false };
    const body = decodeWrite(input.body);
    if (Option.isNone(body)) return { response: failure(400, "invalid-body"), applied: false };
    const token = body.value.token ?? "";
    const { account } = session.value;
    const conversation = yield* input.conversation(account);
    if (Option.isNone(conversation)) return { response: failure(404, "not-found"), applied: false };
    const check = yield* state.spendToken(account, conversation.value.id, token);
    const repeatsAfter = yield* state.repeatsAfter;
    if (check === "used" && repeatsAfter !== undefined) return { response: limitedBy({ applied: false, token }, repeatsAfter), applied: false };
    if (check === "used") return { response: HttpServerResponse.jsonUnsafe({ error: "token-used", token }, { status: 409 }), applied: false };
    if (check === "invalid") return { response: HttpServerResponse.jsonUnsafe({ error: "token", applied: false, token }, { status: 409 }), applied: false };
    const outcome = yield* state.write(operation, account, conversation.value, body.value.text, token);
    const rotated = csrf.rotating === true ? yield* state.rotate(sessionId) : undefined;
    return { response: withSetCookies(outcomeResponse(state, input.origin, outcome), rotated === undefined ? [] : [csrfSetCookie(csrf, rotated)]), applied: applies(outcome.reply) };
  });

const sending = (state: State, csrf: CsrfOptions, request: HttpServerRequest.HttpServerRequest, conversation: WriteInput["conversation"]) =>
  Effect.gen(function* () {
    const { response } = yield* write(state, csrf, "send", {
      origin: located(request).origin,
      cookies: request.cookies,
      csrf: request.headers[csrfHeader],
      account: request.headers[accountHeader],
      conversation,
      body: yield* bodyOf(request),
    });
    return response;
  });

const counted = <E, R>(state: State, operation: Operation, handler: (request: HttpServerRequest.HttpServerRequest) => Effect.Effect<Answer, E, R>) => (request: HttpServerRequest.HttpServerRequest) =>
  Effect.andThen(Effect.andThen(state.request(operation), state.session(request.cookies[sessionCookie])), handler(request));

const pathParam = (name: string) => Effect.map(HttpRouter.params, (params) => params[name] ?? "");

const pathId = pathParam("id");

const streamed = (state: State) =>
  Stream.range(1, streamChunks).pipe(
    Stream.mapEffect(() => Effect.as(Effect.sleep(Duration.millis(10)), new Uint8Array(streamChunk).fill(120))),
    Stream.onExit((exit) => state.streamEnded(Exit.isSuccess(exit) ? "completed" : "cancelled")),
  );

const bodyOf = (request: HttpServerRequest.HttpServerRequest) => Effect.orElseSucceed(request.text, () => "");

const startPage = document("Fixture site", "<h1>Fixture site</h1>");

const guidePage = (title: string, section: string, file: string) =>
  Effect.sync(() => document(title, `<section id="${section}">${Bun.markdown.html(readFileSync(new URL(`../../docs/guides/${file}`, import.meta.url), "utf8"))}</section>`));

const unlessLimited = (state: State, answer: Answer, refusal: Answer, telling: (text: string) => Answer) =>
  Effect.map(state.limited, (limit) => {
    if (limit === undefined) return answer;
    if (limit.form === "text") return telling(askedTooOften(limit.seconds));
    const refused = HttpServerResponse.setStatus(refusal, 429);
    return limit.form === "retry-after" ? HttpServerResponse.setHeader(refused, "retry-after", String(limit.seconds)) : refused;
  });

const postsPage = (state: State) => unlessLimited(state, document("Posts", postList), document("Too many requests", "<h1>Too many requests</h1>"), (text) => document("Posts", `<h1>Posts</h1><p>${text}</p>`));

const morePostsFrom = (state: State, from: number | undefined) =>
  from === undefined
    ? Effect.succeed(failure(400, "invalid-page"))
    : unlessLimited(state, HttpServerResponse.jsonUnsafe(morePosts(from), { headers: uncached }), failure(429, "rate-limited"), (notice) => HttpServerResponse.jsonUnsafe({ posts: [], notice }, { headers: uncached }));

const stepIn = (request: HttpServerRequest.HttpServerRequest) => count(located(request).searchParams.get("step"), 1, 1000) ?? 1;

const typeOf = ({ body, headers }: Answer) => (body._tag === "Raw" && body.body instanceof globalThis.Response ? body.body.headers.get("content-type") : headers["content-type"]);

const unversioned = failure(400, "site-version");

const strictly = HttpRouter.middleware(
  (answering) =>
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const answer = lacksVersion(located(request).pathname, request.headers[versionHeader]) ? unversioned : yield* answering;
      const type = strictType(typeOf(answer), request.headers["sec-fetch-dest"]);
      return type === undefined ? answer : HttpServerResponse.setHeader(answer, "content-type", type);
    }),
  { global: true },
);

const foundOr404 = (found: object | undefined) => (found === undefined ? failure(404, "not-found") : HttpServerResponse.jsonUnsafe(found, { headers: uncached }));

const expired = (answer: Answer) => [sessionCookie, csrfCookie, memberCookie].reduce((one, name) => HttpServerResponse.expireCookieUnsafe(one, name, { path: "/" }), answer);

const visitor = (state: State, board: Board, { cookies }: HttpServerRequest.HttpServerRequest) =>
  Effect.gen(function* () {
    const id = cookies[sessionCookie];
    const session = Option.getOrUndefined(yield* state.session(id));
    if (id === undefined || session === undefined) return undefined;
    const { isGone, issue } = board.member(id, cookies[memberCookie]);
    if (!isGone) return { account: session.account, issue };
    yield* state.signOut(id);
    return undefined;
  });

const askedBack = (path: string, request: HttpServerRequest.HttpServerRequest) => {
  const { pathname, search: query } = located(request);
  return HttpServerResponse.redirect(`${path}?${new URLSearchParams({ to: `${pathname}${query}` }).toString()}`, { status: 302, headers: uncached });
};

const backTo = (request: HttpServerRequest.HttpServerRequest, status: 302 | 303 = 302) => HttpServerResponse.redirect(ownPath(located(request).searchParams.get("to")) ?? "/home", { status, headers: uncached });

const boardRoutes = (state: State, csrf: CsrfOptions, strict: boolean, board: Board) => {
  let turns = 0;
  const page = (title: string, body: string) => HttpServerResponse.setHeaders(document(title, body), uncached);

  const pictured = (png: Uint8Array) => HttpServerResponse.uint8Array(png, { contentType: "image/png", headers: uncached });

  const forMember = (use: (visit: { readonly account: AccountId; readonly issue: () => string }) => Effect.Effect<Answer>) => (request: HttpServerRequest.HttpServerRequest) =>
    Effect.flatMap(visitor(state, board, request), (visit) => (visit === undefined ? Effect.succeed(askedBack("/sign-in", request)) : use(visit)));

  const conversationPage = (id: string) => (request: HttpServerRequest.HttpServerRequest) =>
    forMember(({ account }) =>
      Effect.gen(function* () {
        if (board.isChecked(account)) return askedBack("/check", request);
        if (id === "" || Option.isSome(yield* state.conversation(account, id))) return page("Messages", messagesPage(strict, id, board.movesFor(request.cookies[sessionCookie] ?? "")));
        return HttpServerResponse.setStatus(page("No such conversation", unknownConversation(strict)), 404);
      }),
    )(request);

  const proven = ({ cookies, headers }: HttpServerRequest.HttpServerRequest, use: (account: AccountId) => Effect.Effect<Answer>) =>
    Effect.flatMap(state.session(cookies[sessionCookie]), (session) => {
      if (Option.isNone(session)) return Effect.succeed(failure(401, "signed-out"));
      return headers[csrfHeader] === csrfText(csrf, session.value.csrf) ? use(session.value.account) : Effect.succeed(failure(403, "csrf"));
    });

  const attended = (request: HttpServerRequest.HttpServerRequest, answering: Effect.Effect<Answer>) =>
    signedIn(state, request.cookies, (account) =>
      board.isChecked(account) ? Effect.succeed(failure(403, "person-check")) : Effect.flatMap(answering, (answer) => unlessLimited(state, answer, failure(429, "rate-limited"), (text) => HttpServerResponse.jsonUnsafe({ notice: text }, { headers: uncached }))),
    );

  return [
    HttpRouter.route("GET", "/crossings", forMember(({ account }) => Effect.sync(() => {
      const { from, days } = board.places();
      return page("Crossings", crossingsPage(strict, from, days, `/crossings/board/${board.hangBoard(account)}`));
    }))),
    HttpRouter.route("GET", "/crossings/board/:address", (request) => Effect.flatMap(pathParam("address"), (address) => signedIn(state, request.cookies, (account) => Effect.sync(() => {
      const picture = board.boardAt(address, account);
      return picture === undefined ? failure(404, "not-found") : pictured(picture);
    })))),
    HttpRouter.route("GET", "/picture", Effect.sync(() => page("Picture of the day", picturePage))),
    HttpRouter.route("GET", "/picture/today", Effect.sync(() => pictured(boat()))),
    HttpRouter.route("GET", "/code", Effect.sync(() => page("Enter your code", codePage))),
    HttpRouter.route("POST", "/code", (request) => Effect.map(bodyOf(request), (body) => (new URLSearchParams(body).get("code") === oneTimeCode ? page("Confirmed", "<h1>Thank you</h1>") : HttpServerResponse.setStatus(page("Enter your code", codePage), 403)))),
    HttpRouter.route("GET", "/code/picture", Effect.sync(() => pictured(tree()))),
    HttpRouter.route("GET", "/api/crossings", (request) =>
      proven(request, () =>
        Effect.sync(() => {
          const { searchParams } = located(request);
          return searchParams.get("query") === crossingsQuery ? foundOr404(board.crossings(searchParams.get("from") ?? "", searchParams.get("day") ?? "")) : failure(400, "unknown-query");
        }),
      ),
    ),
    HttpRouter.route("GET", "/harbours", Effect.sync(() => page("Harbour offices", harboursPage(strict)))),
    HttpRouter.route("GET", "/api/harbours", Effect.sync(() => foundOr404(board.harbours()))),
    HttpRouter.route("GET", "/api/harbours/:id", Effect.map(pathId, (id) => foundOr404(board.harbour(id)))),
    HttpRouter.route("GET", "/parcels", Effect.sync(() => page("Parcels", parcelsPage(strict)))),
    HttpRouter.route("GET", "/api/parcels/:id", ({ headers }) => (headers[deskHeader] === deskValue ? Effect.map(pathId, (id) => foundOr404(board.parcel(id))) : Effect.succeed(failure(403, "desk")))),
    HttpRouter.route("GET", "/saved", forMember(({ issue }) => Effect.sync(() => withSetCookies(page("Saved jobs", savedPage(strict)), [`${memberCookie}=${issue()}; Path=/; Max-Age=3600; SameSite=Lax`])))),
    HttpRouter.route("GET", "/api/saved", (request) =>
      Effect.gen(function* () {
        const visit = yield* visitor(state, board, request);
        if (visit === undefined) return failure(401, "signed-out");
        if (!board.endsByReply(visit.account)) return foundOr404(board.savedJobs(visit.account));
        yield* state.signOut(request.cookies[sessionCookie]);
        return expired(failure(401, "signed-out"));
      }),
    ),
    HttpRouter.route("GET", "/sign-in", (request) => Effect.map(visitor(state, board, request), (visit) => (visit === undefined ? page("Sign in to the Board", signInPage) : backTo(request)))),
    HttpRouter.route("GET", "/check", (request) => forMember(({ account }) => Effect.sync(() => (board.isChecked(account) ? page("Is a person here?", checkPage) : backTo(request))))(request)),
    HttpRouter.route("POST", "/check", (request) => forMember(({ account }) => Effect.sync(() => {
      board.passCheck(account);
      return backTo(request, 303);
    }))(request)),
    HttpRouter.route("GET", "/messages", conversationPage("")),
    HttpRouter.route("GET", "/messages/:id", (request) => Effect.flatMap(pathId, (id) => conversationPage(id)(request))),
    HttpRouter.route("POST", "/messages/switched", ({ cookies }) =>
      Effect.sync(() => {
        board.passSwitch(cookies[sessionCookie] ?? "");
        return HttpServerResponse.empty({ status: 204 });
      }),
    ),
    HttpRouter.route("GET", "/api/parts/:id", Effect.map(pathId, (part) => foundOr404(noiseParts.includes(part) ? noiseOf(part, (turns += 1)) : undefined))),
    HttpRouter.route("GET", "/api/comments", (request) => signedIn(state, request.cookies, () => Effect.sync(() => foundOr404(board.commented())))),
    HttpRouter.route("POST", "/api/comments", (request) =>
      proven(request, (account) =>
        Effect.map(bodyOf(request), (body) => {
          const typed = Option.getOrUndefined(decodeTyped(body))?.text.trim() ?? "";
          if (typed === "") return failure(400, "invalid-body");
          board.comment(account, typed);
          return HttpServerResponse.jsonUnsafe(board.commented(), { status: 201 });
        }),
      ),
    ),
    HttpRouter.route("GET", "/write", forMember(() => Effect.sync(() => page("Write to somebody", writePage(strict))))),
    HttpRouter.route("GET", "/api/people", (request) => signedIn(state, request.cookies, () => Effect.sync(() => foundOr404(board.people(located(request).searchParams.get("name") ?? ""))))),
    HttpRouter.route("POST", "/api/people/:id/messages", counted(state, "send", (request) => Effect.flatMap(pathId, (id) => sending(state, csrf, request, (account) => state.conversationWith(account, id))))),
    HttpRouter.route("POST", "/messages/pressed", Effect.succeed(HttpServerResponse.empty({ status: 204 }))),
    HttpRouter.route("GET", "/api/conversations/:id/newest", (request) => Effect.flatMap(pathId, (id) => attended(request, newestMessages(state, request.cookies, located(request), id)))),
    HttpRouter.route("GET", "/updates", Effect.sync(() => HttpServerResponse.stream(Stream.encodeText(board.updates), { contentType: "text/event-stream", headers: uncached }))),
    HttpRouter.route("POST", "/updates/done", (request) => Effect.as(board.done(Number(located(request).searchParams.get("number"))), HttpServerResponse.empty({ status: 204 }))),
    HttpRouter.route(
      "GET",
      "/api/conversations",
      counted(state, "conversations", (request) => {
        const url = located(request);
        const answering = conversationList(state, request.cookies, url);
        return url.searchParams.get("view") === "rows" ? attended(request, answering) : answering;
      }),
    ),
  ];
};

const routes = (state: State, csrf: CsrfOptions, strict: boolean, applying: Applying, board: Board, secondOrigin: string, signedOutLeaves: () => boolean) =>
  HttpRouter.addAll([
    HttpRouter.route("GET", "/", counted(state, "page", (request) =>
      signedOutLeaves() ? Effect.map(state.session(request.cookies[sessionCookie]), (session) => (Option.isSome(session) ? startPage : HttpServerResponse.redirect(`${secondOrigin}/landing`, { status: 302 }))) : Effect.succeed(startPage),
    )),
    HttpRouter.route("*", "/applying/*", (request) => {
      return Effect.map(applying.answer({ at: "origin", method: request.method, url: located(request), body: Effect.orDie(request.text) }, secondOrigin), ({ response }) => response);
    }),
    HttpRouter.route("*", "/reading/*", reading(state, "origin", secondOrigin)),
    ...boardRoutes(state, csrf, strict, board),
    HttpRouter.route("GET", "/en/docs", guidePage("OwnMCP docs", "local", "local.md")),
    HttpRouter.route("GET", "/en/docs/leave", guidePage("Leave OwnMCP", "client", "leave-client.md")),
    HttpRouter.route(
      "POST",
      "/session",
      counted(state, "session", (request) => Effect.flatMap(bodyOf(request), (body) => signInWith(state, csrf, body))),
    ),
    HttpRouter.route(
      "GET",
      "/session",
      counted(state, "session", (request) => signedIn(state, request.cookies, identity(state))),
    ),
    HttpRouter.route(
      "DELETE",
      "/session",
      counted(state, "session", (request) =>
        Effect.as(
          state.signOut(request.cookies[sessionCookie]),
          HttpServerResponse.empty().pipe(HttpServerResponse.expireCookieUnsafe(sessionCookie, { path: "/" }), HttpServerResponse.expireCookieUnsafe(csrfCookie, { path: "/" })),
        ),
      ),
    ),
    HttpRouter.route(
      "POST",
      "/api/conversations/search",
      counted(state, "search", (request) => Effect.flatMap(bodyOf(request), (body) => search(state, request.cookies, body))),
    ),
    HttpRouter.route(
      "GET",
      "/api/conversations/:id",
      counted(state, "conversation", (request) => Effect.flatMap(pathId, (id) => conversationRead(state, request.cookies, id))),
    ),
    HttpRouter.route(
      "GET",
      "/api/conversations/:id/messages",
      counted(state, "messages", (request) => Effect.flatMap(pathId, (id) => messageList(state, request.cookies, located(request), id))),
    ),
    HttpRouter.route(
      "GET",
      "/api/compose",
      counted(state, "compose", (request) => composeRead(state, request.cookies, located(request))),
    ),
    HttpRouter.route("POST", "/api/conversations/:id/messages", counted(state, "send", (request) => Effect.flatMap(pathId, (id) => sending(state, csrf, request, (account) => state.conversation(account, id))))),
    HttpRouter.route(
      "GET",
      "/api/receipts/:id",
      counted(state, "receipt", (request) => Effect.flatMap(pathId, (id) => receiptRead(state, request.cookies, id))),
    ),
    HttpRouter.route(
      "GET",
      "/api/limited/:form",
      counted(state, "limited", () =>
        Effect.gen(function* () {
          const form = yield* pathParam("form");
          if (!isRetryAfterForm(form)) return failure(404, "not-found");
          const now = yield* Clock.currentTimeMillis;
          return failure(429, "rate-limited").pipe(HttpServerResponse.setHeader("retry-after", retryAfter(form, now)));
        }),
      ),
    ),
    HttpRouter.route("*", "/redirect/302", counted(state, "redirect", () => Effect.succeed(HttpServerResponse.redirect(`${secondOrigin}/landing`, { status: 302 })))),
    HttpRouter.route("*", "/redirect/307", counted(state, "redirect", () => Effect.succeed(HttpServerResponse.redirect(`${secondOrigin}/landing`, { status: 307 })))),
    HttpRouter.route("GET", "/probe/checkpoint", counted(state, "probe", () => Effect.succeed(HttpServerResponse.redirect("/checkpoint/challenge/token-7", { status: 302 })))),
    HttpRouter.route("GET", "/probe/login", counted(state, "probe", () => Effect.succeed(HttpServerResponse.redirect("/login", { status: 302 })))),
    HttpRouter.route("GET", "/probe/foreign-checkpoint", counted(state, "probe", () => Effect.succeed(HttpServerResponse.redirect(`${secondOrigin}/checkpoint/challenge/token-7`, { status: 302 })))),
    HttpRouter.route(
      "GET",
      "/probe/alternate",
      counted(state, "alternate", () =>
        Effect.gen(function* () {
          const { requests } = yield* state.count("alternate");
          yield* state.pass("alternate", "before");
          return HttpServerResponse.redirect(requests % 2 === 1 ? "/checkpoint/challenge/token-7" : "/login", { status: 302 });
        }),
      ),
    ),
    HttpRouter.route(
      "GET",
      "/api/quoted",
      counted(state, "messages", (request) => signedIn(state, request.cookies, (account) => Effect.succeed(HttpServerResponse.jsonUnsafe({ account: { id: state.idOf(account) }, text: "Open /checkpoint/challenge/token-7 to continue" })))),
    ),
    HttpRouter.route("*", "/redirect/chain", counted(state, "redirect", () => Effect.succeed(HttpServerResponse.redirect("/redirect/chain/next", { status: 302 })))),
    HttpRouter.route("*", "/redirect/chain/next", counted(state, "redirect", () => Effect.succeed(HttpServerResponse.redirect(`${secondOrigin}/landing`, { status: 307 })))),
    HttpRouter.route(
      "GET",
      "/api/held",
      counted(state, "held", (request) =>
        Effect.andThen(
          state.pass("held", "before"),
          signedIn(state, request.cookies, (account) => {
            const expected = request.headers[accountHeader];
            return expected === undefined || expected === state.idOf(account) ? identity(state)(account) : Effect.succeed(failure(409, "account-mismatch"));
          }),
        ),
      ),
    ),
    HttpRouter.route(
      "GET",
      "/download",
      counted(state, "download", () => Effect.succeed(HttpServerResponse.text("file", { headers: { "content-disposition": 'attachment; filename="file.txt"' } }))),
    ),
    HttpRouter.route(
      "GET",
      "/prerender",
      counted(state, "page", () =>
        Effect.succeed(document("Prerender", `<script type="speculationrules">{"prerender":[{"source":"list","urls":["/next"]}]}</script><a id="next" href="/next">Next</a>`)),
      ),
    ),
    HttpRouter.route("GET", "/next", counted(state, "page", () => Effect.succeed(document("Next", "<h1>Next</h1>")))),
    HttpRouter.route("GET", "/login", counted(state, "page", () => Effect.succeed(document("Sign in", "<h1>Sign in</h1>")))),
    HttpRouter.route("GET", "/login/finish", counted(state, "page", (request) => loginFinish(state, csrf, located(request)))),
    HttpRouter.route("GET", "/checkpoint/challenge/:id", counted(state, "page", () => Effect.succeed(document("Security check", "<h1>Security check</h1>")))),
    HttpRouter.route("GET", "/home", counted(state, "page", () => Effect.succeed(document("Home", "<h1>Home</h1>")))),
    HttpRouter.route("GET", "/open/status", counted(state, "status", () => Effect.as(state.pass("status", "before"), openStatus()))),
    HttpRouter.route("GET", "/open/consent", counted(state, "status", (request) => Effect.succeed(request.cookies["consent"] === "yes" ? openStatus() : failure(403, "consent")))),
    HttpRouter.route("GET", "/open/stations", counted(state, "stations", (request) => stationList(state, request.cookies))),
    HttpRouter.route("GET", "/open/sign-in", counted(state, "session", () => navigationSignIn(state))),
    HttpRouter.route("GET", "/open/connect", counted(state, "page", () => Effect.succeed(connectPage))),
    HttpRouter.route("GET", "/open/connect/popup", counted(state, "page", () => Effect.succeed(connectPopup))),
    HttpRouter.route("GET", "/open/connect/finish", counted(state, "session", () => connectFinish(state))),
    HttpRouter.route("GET", "/typing", counted(state, "page", () => Effect.succeed(typingPage(strict)))),
    HttpRouter.route("GET", "/typing/query", counted(state, "typing", (request) => Effect.succeed(asked(located(request).searchParams.get("q"))))),
    HttpRouter.route("GET", "/typing/path/:text", counted(state, "typing", () => Effect.map(pathParam("text"), asked))),
    HttpRouter.route("POST", "/typing/json", counted(state, "typing", (request) => Effect.map(bodyOf(request), (body) => asked(Option.getOrUndefined(decodeTyped(body))?.text)))),
    HttpRouter.route("POST", "/typing/form", counted(state, "typing", (request) => Effect.map(bodyOf(request), (body) => asked(new URLSearchParams(body).get("q"))))),
    HttpRouter.route("GET", "/controls", counted(state, "page", () => Effect.succeed(controlsPage))),
    HttpRouter.route("POST", "/controls/saved", raising(state, "saved")),
    HttpRouter.route("POST", "/controls/noted", raising(state, "noted")),
    HttpRouter.route("POST", "/controls/pressed", raising(state, "pressed")),
    HttpRouter.route("POST", "/controls/sent", counted(state, "controls", () => Effect.map(state.raise("saved"), () => HttpServerResponse.redirect("/next", { status: 303 })))),
    HttpRouter.route(
      "*",
      "/controls/limited",
      counted(state, "limited", (request) => {
        const { searchParams } = located(request);
        const after = searchParams.get("after");
        return Effect.succeed(HttpServerResponse.text("wait", { status: count(searchParams.get("status") ?? "429", 429, 999) ?? 429, headers: { ...uncached, ...(after === null ? {} : { "retry-after": after }) } }));
      }),
    ),
    HttpRouter.route("POST", "/api/batch", counted(state, "batch", (request) => Effect.flatMap(bodyOf(request), (body) => batched(state, body)))),
    HttpRouter.route("*", "/large/:bytes", counted(state, "large", () => Effect.map(pathParam("bytes"), (bytes) => large(count(bytes, 0, largest))))),
    HttpRouter.route("GET", "/packed/:bytes", counted(state, "large", () => Effect.map(pathParam("bytes"), (bytes) => packed(count(bytes, 0, largest))))),
    HttpRouter.route("GET", "/bytes", counted(state, "large", () => Effect.sync(everyByte))),
    HttpRouter.route("GET", "/echo", counted(state, "status", ({ cookies }) => Effect.succeed(echoed(cookies[sessionCookie] ?? "")))),
    HttpRouter.route("GET", "/sandboxed", counted(state, "page", () => Effect.succeed(sandboxedPage))),
    HttpRouter.route("GET", "/strict", counted(state, "page", () => Effect.succeed(strictPage))),
    HttpRouter.route("*", "/stalled/:name", counted(state, "stalled", (request) => stalled(state, request))),
    HttpRouter.route("GET", "/unsteady/button", counted(state, "page", () => Effect.succeed(document("Moving button", movingButton)))),
    HttpRouter.route("GET", "/unsteady/sign-in", counted(state, "page", (request) => Effect.map(state.session(request.cookies[sessionCookie]), (session) => document("Late sign-in", lateSignIn(stepIn(request), Option.isSome(session), located(request).searchParams.get("at") === "second" ? secondOrigin : undefined))))),
    HttpRouter.route("GET", "/unsteady/new-tab", counted(state, "page", () => Effect.succeed(document("New tab", newTabLink)))),
    HttpRouter.route("GET", "/unsteady/check", counted(state, "page", (request) => Effect.succeed(document("Person check", personCheck(stepIn(request), request.cookies[checkCookie] === "asked"))))),
    HttpRouter.route("GET", "/unsteady/code", counted(state, "page", () => Effect.succeed(document("One-time code", codeButton)))),
    HttpRouter.route("POST", "/unsteady/code", counted(state, "controls", ({ headers }) => Effect.succeed(headers[codeHeader] === oneTimeCode ? HttpServerResponse.jsonUnsafe({ confirmed: true }, { headers: uncached }) : failure(403, "code")))),
    HttpRouter.route("GET", "/unsteady/posts", counted(state, "page", () => Effect.andThen(state.slowly, postsPage(state)))),
    HttpRouter.route("GET", "/unsteady/posts/more", counted(state, "limited", (request) => Effect.andThen(state.slowly, morePostsFrom(state, count(located(request).searchParams.get("from"), 0, 1000))))),
    HttpRouter.route("GET", "/obeying", counted(state, "page", () => Effect.succeed(obeyingPage))),
    HttpRouter.route("GET", "/open/seen", (request) => seen(state, request.cookies)),
    HttpRouter.route(
      "GET",
      "/api/stream",
      counted(state, "stream", () => Effect.succeed(HttpServerResponse.stream(streamed(state), { contentType: "application/octet-stream", headers: { "cache-control": "no-store" } }))),
    ),
    HttpRouter.route(
      "GET",
      "/worker",
      counted(state, "worker", () => Effect.succeed(document("Worker", `<script>navigator.serviceWorker.register("/sw.js", { scope: "/" });</script>`))),
    ),
    HttpRouter.route(
      "GET",
      "/sw.js",
      counted(state, "worker", () =>
        Effect.succeed(HttpServerResponse.text(workerScript, { contentType: "text/javascript", headers: { "service-worker-allowed": "/", "cache-control": "no-store" } })),
      ),
    ),
    HttpRouter.route("GET", "/*", () => Effect.succeed(HttpServerResponse.setStatus(document("Not found", "<h1>Not found</h1>"), 404))),
  ]);

const framed = (request: HttpServerRequest.HttpServerRequest) => {
  const source = located(request).searchParams.get("src") ?? "";
  return /^http:\/\/127\.0\.0\.1:\d+\/$/.test(source) ? document("Frame", `<iframe src="${source}"></iframe>`) : failure(404, "not-found");
};

const signInFor = (request: HttpServerRequest.HttpServerRequest) =>
  /^https?:\/\/127\.0\.0\.1:\d+\/login\/finish\?/u.test(located(request).searchParams.get("back") ?? "") ? document("Sign in", signInElsewhere) : failure(404, "not-found");

const secondOriginRoutes = (state: State) =>
  HttpRouter.addAll([
    HttpRouter.route("*", "/reading/*", reading(state, "second", "")),
    HttpRouter.route("GET", "/frame", (request) => Effect.succeed(framed(request))),
    HttpRouter.route("GET", "/unsteady/sign-in", (request) => Effect.succeed(signInFor(request))),
    HttpRouter.route("*", "/stalled/:name", (request) => stalled(state, request)),
    HttpRouter.route("GET", "/obeying", Effect.succeed(obeyingPage)),
    HttpRouter.route("*", "/*", Effect.succeed(HttpServerResponse.text("second origin"))),
  ]);

type TransportReply = { readonly response: globalThis.Response; readonly drop: boolean | "after-a-byte" };

const kept = (response: Answer): TransportReply => ({ response: HttpServerResponse.toWeb(response), drop: false });

const single = (value: string | readonly string[] | undefined) => (typeof value === "string" ? value : value?.[0]);

const cookiesOf = (request: IncomingMessage) => Cookies.parseHeader(single(request.headers.cookie) ?? "");

const requestText = (request: IncomingMessage) => Effect.promise(() => text(request));

const transportWrite = (state: State, csrf: CsrfOptions, origin: string, request: IncomingMessage, conversationId: string, reused: boolean) =>
  Effect.gen(function* () {
    yield* state.request("transport", "transport");
    if (reused && (yield* state.takeMisdirection("transport"))) return { response: new globalThis.Response(null, { status: 421 }), drop: false };
    const cookies = cookiesOf(request);
    const written = yield* write(state, csrf, "transport", {
      origin,
      cookies,
      csrf: single(request.headers[csrfHeader]),
      account: single(request.headers[accountHeader]),
      conversation: (account) => state.conversation(account, conversationId),
      body: yield* requestText(request),
    });
    const response = HttpServerResponse.toWeb(written.response);
    return { response, drop: written.applied && (yield* state.takeDrop(cookies[sessionCookie])) };
  });

const transportRoute = (state: State, csrf: CsrfOptions, request: IncomingMessage) =>
  Effect.gen(function* () {
    const origin = `http://${request.headers.host ?? hostname}`;
    const reused = yield* state.connection(request.socket);
    const url = new URL(request.url ?? "/", origin);
    const path = url.pathname;
    const target = /^\/transport\/([^/]+)$/u.exec(path)?.[1];
    const receipt = /^\/api\/receipts\/([^/]+)$/u.exec(path)?.[1];
    const cookies = cookiesOf(request);
    if (request.method === "GET" && path === "/") return kept(startPage);
    if (request.method === "GET" && path === "/transport") {
      yield* state.request("page", "transport");
      return kept(document("Transport", "<h1>Transport</h1>"));
    }
    if (request.method === "GET" && path === "/unsteady/messages") {
      yield* state.request("page", "transport");
      return kept(document("Messages", liveMessages));
    }
    if (path === "/session" && (request.method === "GET" || request.method === "POST")) {
      yield* state.request("session", "transport");
      return kept(request.method === "GET" ? yield* signedIn(state, cookies, identity(state)) : yield* signInWith(state, csrf, yield* requestText(request)));
    }
    if (request.method === "GET" && path === "/transport/compose") {
      yield* state.request("compose", "transport");
      return kept(yield* composeRead(state, cookies, url));
    }
    if (request.method === "GET" && target !== undefined) {
      yield* state.request("conversation", "transport");
      return kept(yield* conversationRead(state, cookies, decodeURIComponent(target)));
    }
    if (request.method === "GET" && receipt !== undefined) {
      yield* state.request("receipt", "transport");
      return kept(yield* receiptRead(state, cookies, decodeURIComponent(receipt)));
    }
    if (request.method === "POST" && target !== undefined) return yield* transportWrite(state, csrf, origin, request, decodeURIComponent(target), reused);
    return kept(failure(404, "not-found"));
  });

interface Live {
  readonly feed: Feed;
  readonly gateway: Gateway;
  readonly secondOrigin: string;
  readonly changing: Changing;
  readonly applying: Applying;
  readonly board: Board;
}

const liveAccount = (state: State, { feed, secondOrigin }: Live, route: "events" | "socket", request: IncomingMessage, open: (account: AccountId, entry: Extract<Entry, { readonly _tag: "Open" }>) => void) =>
  Effect.gen(function* () {
    yield* state.request(route, "transport");
    const session = yield* state.session(cookiesOf(request)[sessionCookie]);
    const url = new URL(request.url ?? "/", `http://${hostname}`);
    const resume = single(request.headers["last-event-id"]) || (url.searchParams.get("after") ?? undefined);
    const refused = (answer: Answer, account?: AccountId): TransportReply => {
      feed.note(route, answer.status, account, /^\d+$/u.test(resume ?? "") ? Number(resume) : undefined);
      return kept(answer);
    };
    if (Option.isNone(session)) return refused(failure(401, "signed-out"));
    const { account } = session.value;
    const entry = feed.enter(account, resume);
    if (entry._tag === "Invalid") return refused(failure(400, "invalid-resume"), account);
    if (entry._tag === "Redirect") return refused(HttpServerResponse.redirect(`${secondOrigin}${url.pathname}`, { status: 302 }), account);
    if (entry._tag === "Gone") return refused(HttpServerResponse.jsonUnsafe({ error: "gone", first: entry.first }, { status: 410, headers: uncached }), account);
    open(account, entry);
    return undefined;
  });

const pathOf = (request: IncomingMessage) => new URL(request.url ?? "/", `http://${hostname}`).pathname;

const liveRequest = (state: State, live: Live, request: IncomingMessage, response: ServerResponse) => {
  const path = pathOf(request);
  if (path.startsWith("/reading/")) return refusedByNode(request, response);
  if (path.startsWith("/applying/")) {
    const [url, method] = [new URL(request.url ?? "/", `http://${hostname}`), request.method ?? ""];
    return Effect.map(live.applying.answer({ at: "transport", method, url, body: requestText(request) }, live.secondOrigin), ({ response, isLost }): TransportReply => ({ ...kept(response), drop: isLost ? "after-a-byte" : false }));
  }
  if (path.startsWith("/changing/")) return live.changing.answer(request, csrfHeader);
  if (request.method !== "GET") return undefined;
  if (path === "/tides") return Effect.sync(() => kept(document("Tides", live.board.tides())));
  if (path === "/api/events") return liveAccount(state, live, "events", request, (account, entry) => openStream(live.feed, account, entry, request, response));
  return path === "/api/socket" || path === "/gateway" ? Effect.succeed(kept(failure(426, "upgrade").pipe(HttpServerResponse.setHeader("upgrade", "websocket")))) : undefined;
};

const liveUpgrade = (state: State, live: Live, request: IncomingMessage, socket: Duplex, head: Buffer) => {
  const path = pathOf(request);
  if (path !== "/api/socket" && path !== "/gateway") return undefined;
  if (!isHandshake(request)) return Effect.succeed(kept(failure(400, "handshake")));
  if (path === "/api/socket") return liveAccount(state, live, "socket", request, (account, entry) => openSocket(live.feed, account, entry, request, socket, head));
  return Effect.as(Effect.andThen(state.request("gateway", "transport"), Effect.sync(() => live.gateway.open(request, socket, head))), undefined);
};

const deliver = async (reply: TransportReply, response: ServerResponse) => {
  if (reply.drop === "after-a-byte") {
    response.socket?.end("H");
    return;
  }
  if (reply.drop) {
    response.destroy();
    return;
  }
  const body = Buffer.from(await reply.response.arrayBuffer());
  if (response.destroyed) return;
  const headers = [...reply.response.headers].filter(([name]) => name !== "set-cookie");
  const cookies = reply.response.headers.getSetCookie();
  response.writeHead(reply.response.status, { ...Object.fromEntries(headers), ...(cookies.length === 0 ? {} : { "set-cookie": cookies }), "content-length": String(body.length) });
  response.end(body);
};

const preflight = (port: number) =>
  port === 0
    ? Effect.void
    : Effect.callback<void, PortHeld>((resume) => {
        const probe = createProbe();
        probe.once("error", (cause: NodeJS.ErrnoException) => resume(cause.code === "EADDRINUSE" ? Effect.fail(new PortHeld({ port })) : Effect.die(cause)));
        probe.listen({ port, host: hostname, exclusive: true }, () => probe.close(() => resume(Effect.void)));
      });

const listen = (server: Server, port: number) =>
  Effect.callback<string, HttpServerError.ServeError>((resume) => {
    server.once("error", (cause) => resume(Effect.fail(new HttpServerError.ServeError({ cause }))));
    server.listen(port, hostname, () => {
      const address = server.address();
      resume(typeof address === "object" && address !== null ? Effect.succeed(`http://${hostname}:${address.port}`) : Effect.die(address));
    });
  });

const close = (server: Server, upgraded: ReadonlySet<Duplex>) =>
  Effect.callback<void>((resume) => {
    server.close(() => resume(Effect.void));
    for (const socket of upgraded) socket.destroy();
    server.closeAllConnections();
  });

const typed = (request: IncomingMessage, response: globalThis.Response) => {
  const type = strictType(response.headers.get("content-type"), single(request.headers["sec-fetch-dest"]));
  if (type !== undefined) response.headers.set("content-type", type);
  return response;
};

const loggedByNode = (state: State, request: IncomingMessage, answering: Effect.Effect<TransportReply | undefined>, statusOf: (reply: TransportReply | undefined) => number | undefined) =>
  Effect.gen(function* () {
    const answered = yield* state.log("transport", { method: request.method ?? "", url: new URL(request.url ?? "/", `http://${hostname}`), headers: request.headers, session: cookiesOf(request)[sessionCookie] });
    const reply = yield* answering;
    const status = statusOf(reply);
    if (status !== undefined) yield* answered(status);
    return reply;
  });

const statusOf = (reply: TransportReply) => (reply.drop === false ? reply.response.status : undefined);

const serveTransport = (state: State, csrf: CsrfOptions, strict: boolean, live: Live, port: number) =>
  Effect.gen(function* () {
    const fibers = yield* FiberSet.make<TransportReply | undefined>();
    const run = yield* FiberSet.runtime(fibers)();
    const dressed = (request: IncomingMessage, reply: TransportReply): TransportReply => (strict ? { ...reply, response: typed(request, reply.response) } : reply);
    const answered = (request: IncomingMessage, response: ServerResponse) =>
      strict && lacksVersion(pathOf(request), single(request.headers[versionHeader])) ? Effect.succeed(kept(unversioned)) : (liveRequest(state, live, request, response) ?? transportRoute(state, csrf, request));
    const server = createServer((request, response) => {
      run(loggedByNode(state, request, answered(request, response), (reply) => (reply === undefined ? response.statusCode : statusOf(reply)))).addObserver((exit) => {
        if (Exit.isFailure(exit)) response.destroy();
        else if (exit.value !== undefined) void deliver(dressed(request, exit.value), response).catch(() => response.destroy());
      });
    });
    const upgraded = new Set<Duplex>();
    server.on("upgrade", (request: IncomingMessage, socket: Duplex, head: Buffer) => {
      upgraded.add(socket);
      socket.on("close", () => upgraded.delete(socket));
      socket.on("error", () => {});
      run(loggedByNode(state, request, liveUpgrade(state, live, request, socket, head) ?? transportRoute(state, csrf, request), (reply) => (reply === undefined ? 101 : statusOf(reply)))).addObserver((exit) => {
        if (Exit.isFailure(exit) || exit.value?.drop) socket.destroy();
        else if (exit.value !== undefined) void refuse(socket, dressed(request, exit.value).response).catch(() => socket.destroy());
      });
    });
    return yield* Effect.acquireRelease(listen(server, port), () => Effect.andThen(close(server, upgraded), FiberSet.clear(fibers)));
  });

const portOf = (origin: string) => Number(new URL(origin).port);

const bunServer = (port: number) => BunHttpServer.layer({ hostname, port, gracefulShutdownTimeout: 0 });

const secureServer = ({ key, cert }: { readonly key: string; readonly cert: string }) => BunHttpServer.layer({ hostname, port: 0, tls: { key, cert }, gracefulShutdownTimeout: 0 });

const isCutOff = ({ status, body }: Answer) => body._tag === "Empty" && (status === 499 || status === 503);

const logging = (state: State, at: ArrivedAt) => <E, R>(answering: Effect.Effect<Answer, E, R>) =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const answered = yield* state.log(at, { method: request.method, url: located(request), headers: request.headers, session: request.cookies[sessionCookie] });
    yield* HttpEffect.appendPreResponseHandler((_, response) => Effect.as(isCutOff(response) ? Effect.void : answered(response.status), response));
    return yield* answering;
  });

const serveOn = <E, R>(state: State, at: ArrivedAt, app: Layer.Layer<never, E, R>, server: ReturnType<typeof BunHttpServer.layer>) =>
  Layer.build(HttpRouter.serve(app, { ...quiet, middleware: logging(state, at) }).pipe(Layer.provideMerge(server))).pipe(Effect.map((context) => HttpServer.formatAddress(Context.get(context, HttpServer.HttpServer).address)));

export const make = (options: SiteOptions = {}) =>
  Effect.gen(function* () {
    const ports = options.ports ?? { origin: 0, transport: 0 };
    const csrf = options.csrf ?? {};
    const strict = options.strict === true;
    yield* preflight(ports.origin);
    yield* preflight(ports.transport);
    const made = yield* makeStateWith(strict ? mixedId : (plain) => plain, options.board === true);
    const recognized = new Map<AccountId, number>();
    const state: State = {
      ...made,
      session: (id) => Effect.tap(made.session(id), (session) => Effect.sync(() => Option.isSome(session) && recognized.set(session.value.account, (recognized.get(session.value.account) ?? 0) + 1))),
    };
    let signedOutLeaves = false;
    const secondOrigin = yield* serveOn(state, "second", secondOriginRoutes(state), bunServer(0));
    const feed = yield* makeFeed;
    const gateway = makeGateway(feed);
    const changing = makeChanging(state);
    const applying = makeApplying(state, options.board);
    const board = yield* makeBoard(state, changing);
    const scope = yield* Effect.scope;
    const pages = () => {
      const own = routes(state, csrf, strict, applying, board, secondOrigin, () => signedOutLeaves);
      return strict ? Layer.merge(own, strictly) : own;
    };
    const servedAt = (at: Ports) =>
      Effect.gen(function* () {
        const open = yield* Scope.fork(scope);
        const origins = yield* Effect.all({ origin: serveOn(state, "origin", pages(), bunServer(at.origin)), transportOrigin: serveTransport(state, csrf, strict, { feed, gateway, secondOrigin, changing, applying, board }, at.transport) }).pipe(Scope.provide(open));
        return { ...origins, stop: Scope.close(open, Exit.void) };
      });
    const serveSecure = Effect.gen(function* () {
      const certificate = selfSigned();
      const address = yield* serveOn(state, "origin", pages(), secureServer(certificate));
      return { origin: `https://${new URL(address).host}`, pin: certificate.pin };
    });
    const secure = options.https === true ? yield* serveSecure : undefined;
    let served = yield* servedAt(ports);
    const { origin, transportOrigin } = served;
    return FixtureSite.of({
      origin,
      secondOrigin,
      transportOrigin,
      secure,
      count: state.count,
      requestsAt: state.requestsAt,
      requestsOf: (account) => Effect.sync(() => recognized.get(account) ?? 0),
      secondOriginRequests: state.secondOriginRequests,
      secondOriginPaths: state.secondOriginPaths,
      requests: state.requests,
      arrivals: state.arrivals,
      clearArrivals: state.clearArrivals,
      streamEnds: state.streamEnds,
      hold: state.hold,
      stall: state.stall,
      reply: state.reply,
      misdirect: state.misdirect,
      dropReply: state.dropReply,
      dropReplyAndSwitch: state.dropReplyAndSwitch,
      limitRepeats: state.limitRepeats,
      slowDown: state.slowDown,
      limit: state.limit,
      sendSignedOutAway: Effect.sync(() => {
        signedOutLeaves = true;
      }),
      stop: Effect.suspend(() => served.stop),
      start: Effect.orDie(Effect.map(servedAt({ origin: portOf(origin), transport: portOf(transportOrigin) }), (next) => void (served = next))),
      messages: state.messages,
      add: board.add,
      board: board.directions,
      applied: applying.applied,
      changing: changing.directions,
      live: { ...feed.directions, ...gateway.directions },
    });
  });

export const layerWith = (options: SiteOptions) => Layer.effect(FixtureSite)(make(options));

export const layer = layerWith({});
