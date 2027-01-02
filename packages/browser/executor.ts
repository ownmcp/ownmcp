import type { AttemptExecutor } from "@ownmcp.dev/contracts/attempt";
import { ceilings } from "@ownmcp.dev/core/dispatcher";
import {
  type AccountPaused,
  CeilingReached,
  type ExecutorFailure,
  type Identity,
  OriginDenied,
  type OpenPage,
  type PagesCall,
  type PageVisit,
  type PageVisited,
  type ProbeRole,
  type Proof,
  ProofFailed,
  proves,
  Redirected,
  Rejected,
  ReplyLost,
  SessionChanged,
  type SessionReply,
  type SessionRequest,
  SessionUnavailable,
  type Sign,
  UpstreamChanged,
} from "@ownmcp.dev/core/executor";
import { Clock, Duration, Effect, Fiber, Option, PubSub, Schema, type Scope, Semaphore } from "effect";
import { attach, browserOf, type Session } from "./cdp.ts";
import type { BrowserFailure } from "./errors.ts";
import { expressionOf, markerOf, type PageOutcome, type PageRequest } from "./page.ts";
import type { HandOver, Presses, PressSeen } from "@ownmcp.dev/core/page-press";
import type { PagePresser } from "./page/press.ts";
import { PageNotDrawn } from "./page/tab.ts";
import type { PageReader } from "./page/reader.ts";
import { proofIn, qualified, returned, sameRequest, wrapped } from "./proof.ts";
import type { Event, Generation } from "./supervisor.ts";

export type Witness = Effect.Effect<(seen: Sign) => Effect.Effect<void>>;

export type Binding = {
  readonly generation: Generation;
  readonly current: Effect.Effect<Option.Option<Generation>>;
  readonly target: string;
  readonly targetType: "other" | "page";
  readonly account: string;
  readonly identity: Identity;
  readonly origin: string;
  readonly proof: ProbeRole;
  readonly bodyCeiling?: number;
  readonly timeLimit?: number;
  readonly moved?: Effect.Effect<void>;
  readonly witness?: Witness;
  readonly reader?: Effect.Effect<PageReader, SessionUnavailable, Scope.Scope>;
  readonly presser?: Effect.Effect<PagePresser, SessionUnavailable, Scope.Scope>;
  readonly whilePressing?: <A, E, R>(work: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
};

export type AccountExecutor<Name extends AttemptExecutor = AttemptExecutor> = {
  readonly name: Name;
  readonly prepare: (request: SessionRequest) => Effect.Effect<void, ExecutorFailure>;
  readonly read: (request: SessionRequest) => Effect.Effect<SessionReply, ExecutorFailure>;
  readonly write: (request: SessionRequest) => Effect.Effect<SessionReply, ExecutorFailure>;
};

export type AppChromeExecutor = AccountExecutor<"desktop"> & {
  readonly visits: <A, E, R>(call: PagesCall, walk: (open: OpenPage) => Effect.Effect<A, E, R>) => Effect.Effect<A, E | ExecutorFailure, R>;
  readonly presses: Presses;
};

const visitWithin = 45_000;

export type Watched = Pick<SessionRequest, "unpaused" | "heard">;

export type AppChromeTab = {
  readonly identify: (watched: Watched) => Effect.Effect<Proof, ExecutorFailure>;
  readonly executorFor: (identity: Identity) => AppChromeExecutor;
};

const PageOutcomeSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("reply"), status: Schema.Number, headers: Schema.Record(Schema.String, Schema.String), body: Schema.String }),
  Schema.Struct({ kind: Schema.Literals(["originDenied", "redirected", "ceiling", "ready", "timeout"]) }),
  Schema.Struct({ kind: Schema.Literal("cookie"), name: Schema.String, header: Schema.String, url: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("header"), header: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("failed"), message: Schema.String }),
]);

type World = { readonly contextId: number; readonly binding: string };

const decodeOutcome = Schema.decodeUnknownOption(PageOutcomeSchema);

const decodeRedirect = Schema.decodeUnknownOption(Schema.Struct({ request: Schema.Struct({ url: Schema.String }), redirectResponse: Schema.Struct({ url: Schema.String, status: Schema.Number }) }));

const lost = (account: string) => (failure: BrowserFailure) => (failure._tag === "Refused" ? new SessionChanged({ account }) : new SessionUnavailable({ account }));

const originOf = (url: string) => {
  try {
    return new URL(url).origin;
  } catch {
    return undefined;
  }
};

const alone = (identity: Identity, { subject }: SessionRequest) => identity._tag !== "Anonymous" && subject !== undefined && "exclusive" in subject;

const unanswered = (operation: string) => new ReplyLost({ operation });

const pageRequestOf = (request: SessionRequest, origin: string, ceiling: number, timeLimit: number, send: boolean): PageRequest => ({
  origin,
  method: request.method,
  url: request.url,
  body: request.body,
  headers: request.headers ?? {},
  cookieHeaders: request.cookieHeaders ?? {},
  ceiling,
  timeLimit,
  notAfter: request.notAfter,
  send,
});

const signOf = (failure: ExecutorFailure) => (failure._tag === "ProofFailed" && failure.failure._tag === "Rejected" ? failure.failure.sign : undefined);

const isSignedIn = (proof: Proof) => proof._tag === "Subject" && proof.subject !== undefined && proof.subject !== "";

export const bindAppChromeTab = (binding: Omit<Binding, "identity">): Effect.Effect<AppChromeTab, SessionChanged | SessionUnavailable> =>
  Effect.gen(function* () {
    const { account } = binding;
    const unavailable = new SessionUnavailable({ account });
    const changed = new SessionChanged({ account });
    const ceiling = binding.bodyCeiling ?? ceilings.bodyBytes;
    const timeLimit = binding.timeLimit ?? ceilings.timeMs;
    const browser = browserOf(binding.generation);
    const session: Session = yield* Effect.mapError(attach(binding.generation, binding.target), () => unavailable);

    const target = Effect.mapError(browser("Target.getTargetInfo", { targetId: binding.target }), () => unavailable);
    const topFrame = Effect.map(Effect.mapError(session.send("Page.getFrameTree", {}), lost(account)), (tree) => tree.frameTree.frame);
    const world = (frameId: string) =>
      Effect.gen(function* () {
        const binding = crypto.randomUUID();
        const { executionContextId: contextId } = yield* session.send("Page.createIsolatedWorld", { frameId, worldName: `ownmcp-${binding}` });
        yield* session.send("Runtime.evaluate", { expression: markerOf(binding), contextId, awaitPromise: true, returnByValue: true });
        return { contextId, binding };
      }).pipe(Effect.mapError(() => unavailable));

    const info = (yield* target).targetInfo;
    if (info.type !== binding.targetType || info.subtype !== undefined) return yield* unavailable;
    const top = yield* topFrame;
    if (originOf(top.url) !== binding.origin) return yield* unavailable;
    const context = yield* world(top.id);
    if ((yield* topFrame).loaderId !== top.loaderId) return yield* unavailable;
    const anchor = { generation: binding.generation.directory, loaderId: top.loaderId, context };

    const boundDocument = (operation: string, identity?: Identity) =>
      Effect.gen(function* () {
        const now = yield* topFrame;
        if (identity?._tag === "Anonymous" && now.loaderId !== anchor.loaderId) return yield* changed;
        if (originOf(now.url) !== binding.origin) return yield* Effect.andThen(binding.moved ?? Effect.void, new OriginDenied({ operation }));
        if (now.loaderId !== anchor.loaderId) return yield* changed;
        return anchor.context;
      });

    const inPage = (request: PageRequest, operation: string, { contextId, binding: marker }: World, carriesWrite: boolean, { heard = () => Effect.void }: Watched) =>
      Effect.gen(function* () {
        const evaluated = yield* Effect.mapError(
          session.send(
            "Runtime.evaluate",
            { expression: expressionOf(marker, request), contextId, awaitPromise: true, returnByValue: true },
            Duration.millis(request.timeLimit + 5_000),
          ),
          (failure) => (carriesWrite ? unanswered(operation) : lost(account)(failure)),
        );
        if (evaluated.exceptionDetails !== undefined) return yield* new ReplyLost({ operation });
        if (evaluated.result.value === undefined) return yield* changed;
        const outcome = yield* Option.match(decodeOutcome(evaluated.result.value), {
          onNone: () => Effect.fail(new ReplyLost({ operation })),
          onSome: (decoded): Effect.Effect<PageOutcome> => Effect.succeed(decoded),
        });
        if (outcome.kind === "reply") yield* heard(outcome);
        return outcome;
      });

    const authority = (operation: string, identity?: Identity) =>
      Effect.gen(function* () {
        const current = yield* binding.current;
        if (Option.isNone(current)) return yield* unavailable;
        if (current.value.directory !== anchor.generation) return yield* changed;
        yield* target;
        return yield* boundDocument(operation, identity);
      });

    const probe = binding.proof.request();
    const probeUrl = new URL(probe.url, binding.origin).href;
    const observed = binding.proof.observesRedirect;
    if (observed) yield* Effect.mapError(session.send("Network.enable", {}), () => unavailable);
    const oneProof = yield* Semaphore.make(1);

    const redirectOf = (events: PubSub.Subscription<Event>) =>
      Effect.timeoutOption(
        Effect.gen(function* () {
          for (;;) {
            const event = yield* PubSub.take(events);
            const sent = event.sessionId === session.id && event.method === "Network.requestWillBeSent" ? decodeRedirect(event.params) : Option.none();
            if (Option.isSome(sent) && sent.value.redirectResponse.url === probeUrl) return { status: sent.value.redirectResponse.status, headers: {}, body: "", redirect: sent.value.request.url } satisfies SessionReply;
          }
        }),
        Duration.seconds(1),
      );

    const redirected = new ProofFailed({ failure: new Redirected({ operation: probe.operation }) });

    const cookiesNamed = (name: string, url: string) =>
      Effect.map(Effect.mapError(session.send("Network.getCookies", { urls: [url] }), lost(account)), ({ cookies }) => cookies.filter((cookie) => cookie.name === name));

    const exchanged = (context: World, signsIn: boolean, watched: Watched): Effect.Effect<{ readonly reply: SessionReply; readonly proof: Proof }, ExecutorFailure> =>
      Effect.gen(function* () {
        const events = observed ? Option.some(yield* binding.generation.events) : Option.none();
        const outcome = yield* inPage(pageRequestOf(probe, binding.origin, ceiling, timeLimit, true), probe.operation, context, false, watched);
        switch (outcome.kind) {
          case "redirected": {
            const reply = Option.isSome(events) ? yield* redirectOf(events.value) : Option.none();
            if (Option.isSome(reply)) yield* Effect.mapError(binding.proof.decode(reply.value, undefined), wrapped);
            return yield* redirected;
          }
          case "cookie":
            if (signsIn && (yield* cookiesNamed(outcome.name, outcome.url)).length === 0) return yield* new ProofFailed({ failure: new Rejected({ operation: probe.operation, error: "SignedOut", sign: "unauthorized" }) });
            return yield* new ProofFailed({ failure: new UpstreamChanged({ operation: probe.operation, derived: outcome.header }) });
          case "header":
            return yield* new ProofFailed({ failure: new UpstreamChanged({ operation: probe.operation, derived: outcome.header }) });
          case "ceiling":
            return yield* new CeilingReached({ operation: probe.operation, ceiling: "body" });
          case "failed":
          case "timeout":
            return yield* new ProofFailed({ failure: unanswered(probe.operation) });
          case "reply":
            break;
          default:
            return yield* changed;
        }
        const reply: SessionReply = { status: outcome.status, headers: outcome.headers, body: outcome.body };
        return { reply, proof: yield* proofIn(reply, binding.proof, probe.operation) };
      }).pipe(Effect.scoped, Effect.catchTag("ReplyLost", () => Effect.fail(changed)));

    const { witness = Effect.succeed(() => Effect.void) } = binding;

    const witnessed = (context: World, signsIn: boolean, watched: Watched) =>
      Effect.flatMap(witness, (seen) =>
        exchanged(context, signsIn, watched).pipe(
          Effect.tap(({ proof }) => (isSignedIn(proof) ? seen("signedIn") : Effect.void)),
          Effect.tapError((failure) => {
            const sign = signOf(failure);
            return sign === undefined ? Effect.void : seen(sign);
          }),
        ),
      );

    const probed = (context: World, signsIn: boolean, watched: Watched) => {
      const proving = Effect.andThen(watched.unpaused ?? Effect.void, witnessed(context, signsIn, watched));
      return observed
        ? Effect.flatMap(
            Effect.uninterruptibleMask((restore) => Effect.andThen(restore(Semaphore.take(oneProof, 1)), Effect.forkDetach(Effect.ensuring(proving, Semaphore.release(oneProof, 1))))),
            Fiber.join,
          )
        : proving;
    };

    const proved = (context: World, identity: Identity, watched: Watched) =>
      Effect.flatMap(Effect.catchTag(probed(context, identity._tag === "Subject", watched), "CeilingReached", () => Effect.fail(changed)), ({ reply, proof }) => (proves(identity, proof) ? Effect.succeed(reply) : Effect.fail(changed)));

    const cookieFailure = (name: string, header: string, url: string, operation: string) =>
      Effect.flatMap(cookiesNamed(name, url), (cookies) => Effect.fail(cookies.some(({ httpOnly }) => httpOnly) ? new UpstreamChanged({ operation, derived: header }) : unavailable));

    const run = (identity: Identity, request: SessionRequest, send: boolean, effect: "read" | "write") =>
      Effect.gen(function* () {
        if (!alone(identity, request) && !qualified(identity, request, send, effect)) return yield* new UpstreamChanged({ operation: request.operation });
        if (request.account !== account) return yield* changed;
        const context = yield* authority(request.operation, identity);
        const { unpaused = Effect.void } = request;
        const proof = yield* proved(context, identity, request);
        const outcome: PageOutcome =
          send && effect === "read" && sameRequest(request, probe)
            ? { kind: "reply", ...proof }
            : yield* Effect.andThen(unpaused, inPage(pageRequestOf(request, binding.origin, ceiling, timeLimit, send), request.operation, context, send && effect === "write", request));
        switch (outcome.kind) {
          case "originDenied":
            return yield* new OriginDenied({ operation: request.operation });
          case "redirected":
            return yield* new Redirected({ operation: request.operation });
          case "ceiling":
            return yield* new CeilingReached({ operation: request.operation, ceiling: "body" });
          case "cookie":
            return yield* cookieFailure(outcome.name, outcome.header, outcome.url, request.operation);
          case "header":
            return yield* new UpstreamChanged({ operation: request.operation, derived: outcome.header });
          case "failed":
            return yield* new ReplyLost({ operation: request.operation });
          case "timeout":
            return yield* unanswered(request.operation);
          case "ready":
            return undefined;
          case "reply":
            return yield* returned({ status: outcome.status, headers: outcome.headers, body: outcome.body }, { identity, request, effect, again: Effect.flatMap(authority(request.operation, identity), (now) => proved(now, identity, request)) });
        }
      });

    const sentTo = (landing: string): SessionReply => ({ status: 302, headers: {}, body: "", redirect: landing });

    const landed = (reply: SessionReply, seen: (sign: Sign) => Effect.Effect<void>) =>
      Effect.catch(Effect.asVoid(binding.proof.decode(reply, undefined)), (failure) =>
        failure._tag === "Rejected" && failure.sign !== undefined ? Effect.andThen(seen(failure.sign), Effect.fail(wrapped(failure))) : Effect.void,
      );

    const { reader, presser, whilePressing = (work) => work } = binding;

    const inTurn = <A>(opening: Effect.Effect<A, SessionUnavailable, Scope.Scope>, startBy: number) => Effect.flatMap(Clock.currentTimeMillis, (now) => Effect.timeoutOption(opening, Duration.millis(Math.max(0, startBy - now))));

    const opened = (reader: PageReader, seen: (sign: Sign) => Effect.Effect<void>) => ({ operation, url, page, limit, pager, notAfter, account: asked, unpaused = Effect.void, heard = () => Effect.void }: PageVisit): Effect.Effect<PageVisited, ExecutorFailure> =>
      Effect.gen(function* () {
        if (asked !== account) return yield* changed;
        yield* unpaused;
        const until = notAfter ?? (yield* Clock.currentTimeMillis) + visitWithin;
        const found = yield* Effect.catchTag(reader.visit({ operation, url, page, notAfter: until, ...(limit === undefined ? {} : { limit }), ...(pager === undefined ? {} : { pager }) }), "PageNotDrawn", () => Effect.fail(unavailable));
        const landedAt = (landing: string) => landed(sentTo(landing), seen);
        if (found.kind === "status") {
          const reply = { status: found.status, headers: found.headers, body: "" };
          yield* landedAt(found.landing);
          yield* heard(reply);
          return { kind: "reply", reply };
        }
        if (found.kind === "elsewhere") {
          yield* landedAt(found.landing);
          return { kind: "reply", reply: sentTo(found.landing) };
        }
        return found.kind === "read" ? found : { kind: found.kind };
      });

    const visits = <A, E, R>(identity: Identity, { operation, startBy, ...call }: PagesCall, walk: (open: OpenPage) => Effect.Effect<A, E, R>): Effect.Effect<A, E | ExecutorFailure, R> =>
      Effect.gen(function* () {
        if (reader === undefined || identity._tag === "Anonymous") return yield* new UpstreamChanged({ operation });
        if (call.account !== account) return yield* changed;
        const signedIn = Effect.flatMap(authority(operation, identity), (context) => proved(context, identity, call));
        yield* signedIn;
        const seen = yield* witness;
        const walked = yield* Effect.scoped(Effect.flatMap(inTurn(reader, startBy), (pages): Effect.Effect<A, E | ExecutorFailure, R> => (Option.isNone(pages) ? Effect.fail(unanswered(operation)) : walk(opened(pages.value, seen))))) as Effect.Effect<A, E | ExecutorFailure, R>;
        yield* signedIn;
        return walked;
      });

    const pressedAt = (identity: Identity): Presses => <E>({ account: asked, operation, url, press, row, compare, answers, keepsBox, proof, startBy, notAfter, unpaused = Effect.void, wanted = Effect.void, heard = () => Effect.void }: Parameters<Presses>[0], handOver: HandOver<E>) =>
      Effect.gen(function* () {
        if (presser === undefined || identity._tag === "Anonymous") return yield* new UpstreamChanged({ operation });
        if (asked !== account) return yield* changed;
        const signedIn = Effect.flatMap(authority(operation, identity), (context) => proved(context, identity, { unpaused, heard }));
        yield* signedIn;
        const seen = yield* witness;
        return yield* Effect.scoped(
          Effect.flatMap(inTurn(presser, startBy), (opened): Effect.Effect<PressSeen, ExecutorFailure | E> => {
            if (Option.isNone(opened)) return Effect.fail(unanswered(operation));
            const visit = { operation, url, press, notAfter, unpaused, wanted, ...(row === undefined ? {} : { row }), ...(compare === undefined ? {} : { compare }), ...(answers === undefined ? {} : { answers }), ...(keepsBox === undefined ? {} : { keepsBox }), ...(proof === undefined ? {} : { proof }) };
            const pressed = Effect.andThen(
              authority(operation, identity),
              Effect.catchIf(opened.value.press<E | ExecutorFailure>(visit, (submit) => Effect.andThen(signedIn, handOver(submit))), (failure) => failure instanceof PageNotDrawn, () => Effect.fail(unavailable)),
            );
            return whilePressing(
              Effect.flatMap(pressed, (found): Effect.Effect<PressSeen, ExecutorFailure> => {
                if (found.kind === "did") return Effect.succeed(found);
                if (found.kind === "elsewhere") return Effect.as(landed(sentTo(found.landing), seen), { kind: "reply", reply: sentTo(found.landing) });
                if (found.kind !== "status") return Effect.succeed({ kind: found.kind });
                const reply = { status: found.status, headers: found.headers, body: "" };
                return Effect.as(Effect.andThen(landed(sentTo(found.landing), seen), heard(reply)), { kind: "reply", reply });
              }),
            );
          }),
        );
      });

    const replied = (identity: Identity, request: SessionRequest, effect: "read" | "write") =>
      Effect.flatMap(run(identity, request, true, effect), (reply) => (reply === undefined ? Effect.fail(new ReplyLost({ operation: request.operation })) : Effect.succeed(reply)));

    return {
      identify: (watched) => Effect.flatMap(authority(probe.operation), (context) => Effect.map(probed(context, true, watched), ({ proof }) => proof)),
      executorFor: (identity) => ({
        name: "desktop",
        prepare: (request) => Effect.asVoid(run(identity, request, false, "write")),
        read: (request) => replied(identity, request, "read"),
        write: (request) => replied(identity, request, "write"),
        visits: (call, walk) => visits(identity, call, walk),
        presses: pressedAt(identity),
      }),
    } satisfies AppChromeTab;
  });

export const bindAppChrome = ({ identity, ...binding }: Binding): Effect.Effect<AppChromeExecutor, SessionChanged | SessionUnavailable> => Effect.map(bindAppChromeTab(binding), ({ executorFor }) => executorFor(identity));
