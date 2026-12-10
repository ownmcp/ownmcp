import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { text } from "node:stream/consumers";
import * as BunHttpServer from "@effect/platform-bun/BunHttpServer";
import { Clock, Context, Duration, Effect, Exit, FiberSet, Layer, Option, Schema, Stream } from "effect";
import { Cookies, HttpRouter, HttpServer, HttpServerError, HttpServerRequest, HttpServerResponse } from "effect/http";
import { isRetryAfterForm, type RetryAfterForm, retryAfter } from "./retry-after.ts";
import {
  type AccountId,
  accounts,
  type Counts,
  type HeldOperation,
  type Hold,
  type Message,
  makeState,
  type Operation,
  otherAccount,
  type Outcome,
  type Reply,
  type Side,
  type State,
  type StreamEnds,
  type WriteOperation,
} from "./state.ts";

export type { AccountId, Counts, HeldOperation, Hold, Message, Operation, Reply, Side, StreamEnds, WriteOperation } from "./state.ts";
export { type RetryAfterForm, retryAfterForms, retryAfterSeconds } from "./retry-after.ts";

export const sessionCookie = "sid";
export const csrfCookie = "csrf";
export const csrfHeader = "x-csrf-token";
export const pageSize = 2;
export const streamChunk = 65_536;
export const streamChunks = 128;

export class FixtureSite extends Context.Service<
  FixtureSite,
  {
    readonly origin: string;
    readonly secondOrigin: string;
    readonly transportOrigin: string;
    readonly count: (operation: Operation) => Effect.Effect<Counts>;
    readonly secondOriginRequests: Effect.Effect<number>;
    readonly secondOriginPaths: Effect.Effect<readonly string[]>;
    readonly streamEnds: Effect.Effect<StreamEnds>;
    readonly hold: (operation: HeldOperation, side: Side) => Effect.Effect<Hold>;
    readonly reply: (operation: WriteOperation, replies: readonly Reply[]) => Effect.Effect<void>;
    readonly misdirect: (requests: number) => Effect.Effect<void>;
    readonly throttle: (operation: Operation) => Effect.Effect<void>;
    readonly dropReply: Effect.Effect<void>;
    readonly messages: (conversationId: string) => Effect.Effect<readonly Message[]>;
  }
>()("@ownmcp/fixture-site/FixtureSite") {}

const loopback = { hostname: "127.0.0.1", port: 0, disablePreemptiveShutdown: true } as const;
const quiet = { disableLogger: true, disableListenLog: true } as const;
const cacheable = { "cache-control": "private, max-age=600" };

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

const SignIn = Schema.fromJsonString(Schema.Struct({ account: Schema.Literals(["a", "b"]) }));
const WriteBody = Schema.fromJsonString(Schema.Struct({ text: Schema.String, token: Schema.optionalKey(Schema.String) }));
const decodeSignIn = Schema.decodeUnknownOption(SignIn);
const decodeWrite = Schema.decodeUnknownOption(WriteBody);

const located = (request: HttpServerRequest.HttpServerRequest) =>
  Option.getOrElse(HttpServerRequest.toURL(request), () => new URL(request.url, `http://${loopback.hostname}`));

const withCursor = (url: URL, cursor: number) => {
  const next = new URL(url);
  next.searchParams.set("cursor", String(cursor));
  return next.href;
};

const paged = <A>(url: URL, items: readonly A[]) => {
  const cursor = Number(url.searchParams.get("cursor") ?? "0");
  const start = Number.isSafeInteger(cursor) && cursor > 0 ? cursor : 0;
  const end = start + pageSize;
  const next = end < items.length ? withCursor(url, end) : null;
  return HttpServerResponse.jsonUnsafe({ items: items.slice(start, end), next }, { headers: next === null ? cacheable : { ...cacheable, link: `<${next}>; rel="next"` } });
};

const applies = (reply: Reply) => reply !== "refusal" && reply !== "duplicate";

const outcomeResponse = (origin: string, outcome: Outcome) => {
  switch (outcome.reply) {
    case "receipt":
      return HttpServerResponse.jsonUnsafe(outcome.receipt, { status: 201 });
    case "accepted": {
      const location = `${origin}/api/receipts/${outcome.receipt.messageId}`;
      return HttpServerResponse.jsonUnsafe({ status: "accepted", receipt: location }, { status: 202, headers: { location } });
    }
    case "bare-error":
      return HttpServerResponse.empty({ status: 500 });
    case "refusal":
      return HttpServerResponse.jsonUnsafe({ error: "refused", applied: false }, { status: 409 });
    case "partial":
      return HttpServerResponse.jsonUnsafe({ conversationId: outcome.receipt.conversationId }, { status: 200 });
    case "duplicate":
      return HttpServerResponse.jsonUnsafe(outcome.receipt, { status: 200 });
    case "other-account":
      return HttpServerResponse.jsonUnsafe({ ...outcome.receipt, account: otherAccount(outcome.receipt.account) }, { status: 201 });
  }
};

type Tokens = Map<string, { readonly account: AccountId; readonly conversationId: string }>;

const spends = (tokens: Tokens, token: string | undefined, account: AccountId, conversationId: string) =>
  Effect.sync(() => {
    if (token === undefined) return false;
    const issued = tokens.get(token);
    if (issued === undefined || issued.account !== account || issued.conversationId !== conversationId) return false;
    tokens.delete(token);
    return true;
  });

type WriteInput = {
  readonly tokens: Tokens;
  readonly origin: string;
  readonly cookies: Readonly<Record<string, string>>;
  readonly csrf: string | undefined;
  readonly conversationId: string;
  readonly body: string;
};

const write = (state: State, operation: WriteOperation, input: WriteInput) =>
  Effect.gen(function* () {
    const session = yield* state.session(input.cookies[sessionCookie]);
    if (Option.isNone(session)) return { response: failure(401, "signed-out"), applied: false };
    if (input.csrf !== session.value.csrf) return { response: failure(403, "csrf"), applied: false };
    const conversation = yield* state.conversation(session.value.account, input.conversationId);
    if (Option.isNone(conversation)) return { response: failure(404, "not-found"), applied: false };
    const body = decodeWrite(input.body);
    if (Option.isNone(body)) return { response: failure(400, "invalid-body"), applied: false };
    if (!(yield* spends(input.tokens, body.value.token, session.value.account, conversation.value.id))) return { response: failure(403, "token"), applied: false };
    const outcome = yield* state.write(operation, session.value.account, conversation.value, body.value.text);
    return { response: outcomeResponse(input.origin, outcome), applied: applies(outcome.reply) };
  });

const signedInWith = <A>(state: State, cookies: Readonly<Record<string, string>>, use: (account: AccountId) => Effect.Effect<HttpServerResponse.HttpServerResponse, never, A>) =>
  Effect.flatMap(state.session(cookies[sessionCookie]), (session) => (Option.isNone(session) ? Effect.succeed(failure(401, "signed-out")) : use(session.value.account)));

const signedIn = <A>(state: State, request: HttpServerRequest.HttpServerRequest, use: (account: AccountId) => Effect.Effect<HttpServerResponse.HttpServerResponse, never, A>) =>
  signedInWith(state, request.cookies, use);

const identity = (account: AccountId) => Effect.succeed(HttpServerResponse.jsonUnsafe({ account: { id: account, name: accounts[account] } }));

const receiptOf = (state: State, account: AccountId, id: string) =>
  Effect.map(state.receipt(account, id), (receipt) => (Option.isNone(receipt) ? failure(404, "not-found") : HttpServerResponse.jsonUnsafe(receipt.value)));

const counted = <E, R>(state: State, operation: Operation, handler: (request: HttpServerRequest.HttpServerRequest) => Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>) =>
  (request: HttpServerRequest.HttpServerRequest) =>
    Effect.andThen(
      state.request(operation),
      Effect.flatMap(state.takeThrottle(operation), (throttled) => (throttled ? Effect.map(Clock.currentTimeMillis, limited("seconds")) : handler(request))),
    );

const limited = (form: RetryAfterForm) => (now: number) => failure(429, "rate-limited").pipe(HttpServerResponse.setHeader("retry-after", retryAfter(form, now)));

const pathParam = (name: string) => Effect.map(HttpRouter.params, (params) => params[name] ?? "");

const pathId = pathParam("id");

const streamed = (state: State) =>
  Stream.range(1, streamChunks).pipe(
    Stream.mapEffect(() => Effect.as(Effect.sleep(Duration.millis(10)), new Uint8Array(streamChunk).fill(120))),
    Stream.onExit((exit) => state.streamEnded(Exit.isSuccess(exit) ? "completed" : "cancelled")),
  );

const compose = (tokens: Tokens, account: AccountId, conversationId: string) =>
  Effect.sync(() => {
    const token = crypto.randomUUID();
    tokens.set(token, { account, conversationId });
    return HttpServerResponse.jsonUnsafe({ token }, { headers: { "cache-control": "no-store" } });
  });

const owned = (state: State, account: AccountId, use: (conversation: { readonly id: string; readonly title: string }) => Effect.Effect<HttpServerResponse.HttpServerResponse>) =>
  Effect.flatMap(Effect.flatMap(pathId, (id) => state.conversation(account, id)), (conversation) => (Option.isNone(conversation) ? Effect.succeed(failure(404, "not-found")) : use(conversation.value)));

const routes = (state: State, secondOrigin: string, tokens: Tokens) =>
  HttpRouter.addAll([
    HttpRouter.route("GET", "/", counted(state, "page", () => Effect.succeed(document("Fixture site", "<h1>Fixture site</h1>")))),
    HttpRouter.route(
      "POST",
      "/session",
      counted(state, "session", (request) =>
        Effect.gen(function* () {
          const body = decodeSignIn(yield* Effect.orElseSucceed(request.text, () => ""));
          if (Option.isNone(body)) return failure(400, "unknown-account");
          const { id, session } = yield* state.signIn(body.value.account);
          return HttpServerResponse.jsonUnsafe({ account: { id: session.account, name: accounts[session.account] } }).pipe(
            HttpServerResponse.setCookieUnsafe(sessionCookie, id, { httpOnly: true, sameSite: "lax", path: "/" }),
            HttpServerResponse.setCookieUnsafe(csrfCookie, session.csrf, { sameSite: "lax", path: "/" }),
          );
        }),
      ),
    ),
    HttpRouter.route(
      "GET",
      "/session",
      counted(state, "session", (request) => signedIn(state, request, identity)),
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
      "GET",
      "/api/conversations",
      counted(state, "conversations", (request) =>
        signedIn(state, request, (account) =>
          Effect.map(state.conversations(account), (found) =>
            paged(
              located(request),
              found.map(({ id, title }) => ({ id, title })),
            ),
          ),
        ),
      ),
    ),
    HttpRouter.route(
      "GET",
      "/api/conversations/:id",
      counted(state, "conversations", (request) =>
        signedIn(state, request, (account) => owned(state, account, ({ id, title }) => Effect.succeed(HttpServerResponse.jsonUnsafe({ conversation: { id, title } }, { headers: { "cache-control": "no-store" } })))),
      ),
    ),
    HttpRouter.route(
      "GET",
      "/api/conversations/:id/compose",
      counted(state, "compose", (request) => signedIn(state, request, (account) => owned(state, account, ({ id }) => compose(tokens, account, id)))),
    ),
    HttpRouter.route(
      "GET",
      "/api/conversations/:id/messages",
      counted(state, "messages", (request) =>
        signedIn(state, request, (account) =>
          Effect.gen(function* () {
            const conversation = yield* state.conversation(account, yield* pathId);
            return Option.isNone(conversation) ? failure(404, "not-found") : paged(located(request), conversation.value.messages);
          }),
        ),
      ),
    ),
    HttpRouter.route(
      "POST",
      "/api/conversations/:id/messages",
      counted(state, "send", (request) =>
        Effect.gen(function* () {
          const written = yield* write(state, "send", {
            tokens,
            origin: located(request).origin,
            cookies: request.cookies,
            csrf: request.headers[csrfHeader],
            conversationId: yield* pathId,
            body: yield* Effect.orElseSucceed(request.text, () => ""),
          });
          return written.response;
        }),
      ),
    ),
    HttpRouter.route(
      "GET",
      "/api/receipts/:id",
      counted(state, "receipt", (request) => signedIn(state, request, (account) => Effect.flatMap(pathId, (id) => receiptOf(state, account, id)))),
    ),
    HttpRouter.route(
      "GET",
      "/api/limited/:form",
      counted(state, "limited", () =>
        Effect.gen(function* () {
          const form = yield* pathParam("form");
          if (!isRetryAfterForm(form)) return failure(404, "not-found");
          return limited(form)(yield* Clock.currentTimeMillis);
        }),
      ),
    ),
    HttpRouter.route("*", "/redirect/302", counted(state, "redirect", () => Effect.succeed(HttpServerResponse.redirect(`${secondOrigin}/landing`, { status: 302 })))),
    HttpRouter.route("*", "/redirect/307", counted(state, "redirect", () => Effect.succeed(HttpServerResponse.redirect(`${secondOrigin}/landing`, { status: 307 })))),
    HttpRouter.route("*", "/redirect/chain", counted(state, "redirect", () => Effect.succeed(HttpServerResponse.redirect("/redirect/chain/next", { status: 302 })))),
    HttpRouter.route("*", "/redirect/chain/next", counted(state, "redirect", () => Effect.succeed(HttpServerResponse.redirect(`${secondOrigin}/landing`, { status: 307 })))),
    HttpRouter.route(
      "GET",
      "/api/held",
      counted(state, "held", (request) => Effect.andThen(state.pass("held", "before"), signedIn(state, request, identity))),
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
  ]);

const framed = (request: HttpServerRequest.HttpServerRequest) => {
  const source = located(request).searchParams.get("src") ?? "";
  return /^http:\/\/127\.0\.0\.1:\d+\/$/.test(source) ? document("Frame", `<iframe src="${source}"></iframe>`) : failure(404, "not-found");
};

const secondOriginRoutes = (state: State) =>
  HttpRouter.addAll([
    HttpRouter.route("GET", "/frame", (request) => Effect.as(state.secondOriginRequest(located(request).pathname), framed(request))),
    HttpRouter.route("*", "/*", (request) => Effect.as(state.secondOriginRequest(located(request).pathname), HttpServerResponse.text("second origin"))),
  ]);

type TransportReply = { readonly response: Response; readonly drop: boolean };

const kept = (response: Response): TransportReply => ({ response, drop: false });

const single = (value: string | readonly string[] | undefined) => (typeof value === "string" ? value : value?.[0]);

const cookiesOf = (request: IncomingMessage) => Cookies.parseHeader(single(request.headers.cookie) ?? "");

const transportWrite = (state: State, tokens: Tokens, origin: string, request: IncomingMessage, conversationId: string, reused: boolean) =>
  Effect.gen(function* () {
    yield* state.request("transport");
    if (reused && (yield* state.takeMisdirection("transport"))) return kept(new Response(null, { status: 421 }));
    const written = yield* write(state, "transport", {
      tokens,
      origin,
      cookies: cookiesOf(request),
      csrf: single(request.headers[csrfHeader]),
      conversationId,
      body: yield* Effect.promise(() => text(request)),
    });
    const response = HttpServerResponse.toWeb(written.response);
    return written.applied && (yield* state.takeDrop) ? { response, drop: true } : kept(response);
  });

const transportRoute = (state: State, tokens: Tokens, request: IncomingMessage) =>
  Effect.gen(function* () {
    const origin = `http://${request.headers.host ?? loopback.hostname}`;
    const reused = yield* state.connection(request.socket);
    const path = new URL(request.url ?? "/", origin).pathname;
    const target = /^\/transport\/([^/]+)$/.exec(path)?.[1];
    const receipt = /^\/api\/receipts\/([^/]+)$/.exec(path)?.[1];
    if (request.method === "GET" && path === "/transport") {
      yield* state.request("page");
      return kept(HttpServerResponse.toWeb(document("Transport", "<h1>Transport</h1>")));
    }
    if (request.method === "GET" && path === "/session") {
      yield* state.request("session");
      return kept(HttpServerResponse.toWeb(yield* signedInWith(state, cookiesOf(request), identity)));
    }
    if (request.method === "GET" && receipt !== undefined) {
      yield* state.request("receipt");
      return kept(HttpServerResponse.toWeb(yield* signedInWith(state, cookiesOf(request), (account) => receiptOf(state, account, decodeURIComponent(receipt)))));
    }
    if (request.method === "POST" && target !== undefined) return yield* transportWrite(state, tokens, origin, request, decodeURIComponent(target), reused);
    return kept(HttpServerResponse.toWeb(failure(404, "not-found")));
  });

const deliver = async (reply: TransportReply, response: ServerResponse) => {
  if (reply.drop) {
    response.destroy();
    return;
  }
  const body = Buffer.from(await reply.response.arrayBuffer());
  if (response.destroyed) return;
  response.writeHead(reply.response.status, { ...Object.fromEntries(reply.response.headers), "content-length": String(body.length) });
  response.end(body);
};

const listen = (server: Server) =>
  Effect.callback<string, HttpServerError.ServeError>((resume) => {
    server.once("error", (cause) => resume(Effect.fail(new HttpServerError.ServeError({ cause }))));
    server.listen(0, loopback.hostname, () => {
      const address = server.address();
      resume(typeof address === "object" && address !== null ? Effect.succeed(`http://${loopback.hostname}:${address.port}`) : Effect.die(address));
    });
  });

const close = (server: Server) =>
  Effect.callback<void>((resume) => {
    server.close(() => resume(Effect.void));
    server.closeAllConnections();
  });

const serveTransport = (state: State, tokens: Tokens) =>
  Effect.gen(function* () {
    const fibers = yield* FiberSet.make<TransportReply>();
    const run = yield* FiberSet.runtime(fibers)();
    const server = createServer((request, response) => {
      run(transportRoute(state, tokens, request)).addObserver((exit) => {
        if (Exit.isSuccess(exit)) void deliver(exit.value, response).catch(() => response.destroy());
        else response.destroy();
      });
    });
    return yield* Effect.acquireRelease(listen(server), () => Effect.andThen(close(server), FiberSet.clear(fibers)));
  });

const serveOn = <E, R>(app: Layer.Layer<never, E, R>, server: ReturnType<typeof BunHttpServer.layer>) =>
  Layer.build(HttpRouter.serve(app, quiet).pipe(Layer.provideMerge(server))).pipe(Effect.map((context) => HttpServer.formatAddress(Context.get(context, HttpServer.HttpServer).address)));

export const makeAt = (port: number) =>
  Effect.gen(function* () {
    const state = yield* makeState;
    const tokens: Tokens = new Map();
    const secondOrigin = yield* serveOn(secondOriginRoutes(state), BunHttpServer.layer(loopback));
    const origin = yield* serveOn(routes(state, secondOrigin, tokens), BunHttpServer.layer({ ...loopback, port }));
    const transportOrigin = yield* serveTransport(state, tokens);
    return FixtureSite.of({
      origin,
      secondOrigin,
      transportOrigin,
      count: state.count,
      secondOriginRequests: state.secondOriginRequests,
      secondOriginPaths: state.secondOriginPaths,
      streamEnds: state.streamEnds,
      hold: state.hold,
      reply: state.reply,
      misdirect: state.misdirect,
      throttle: state.throttle,
      dropReply: state.dropReply,
      messages: state.messages,
    });
  });

export const make = makeAt(0);

export const layerAt = (port: number) => Layer.effect(FixtureSite)(makeAt(port));

export const layer = layerAt(0);
