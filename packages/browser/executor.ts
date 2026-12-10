import { ceilings } from "@ownmcp/core/dispatcher";
import {
  CeilingReached,
  type ExecutorFailure,
  OriginDenied,
  Redirected,
  ReplyLost,
  SessionChanged,
  type SessionReply,
  type SessionRequest,
  SessionUnavailable,
  UpstreamChanged,
} from "@ownmcp/core/executor";
import { Duration, Effect, Option, Schema } from "effect";
import { attach, type Session } from "./cdp.ts";
import type { BrowserFailure } from "./errors.ts";
import { expressionOf, type PageOutcome, type PageRequest } from "./page.ts";
import type { Generation } from "./supervisor.ts";

export type Proof = { readonly url: string; readonly subject: ReadonlyArray<string> };

export type Binding = {
  readonly generation: Generation;
  readonly current: Effect.Effect<Option.Option<Generation>>;
  readonly target: string;
  readonly account: string;
  readonly subject: string;
  readonly origin: string;
  readonly proof: Proof;
  readonly bodyCeiling?: number;
};

export type AppChromeExecutor = {
  readonly read: (request: SessionRequest) => Effect.Effect<SessionReply, ExecutorFailure>;
  readonly write: (request: SessionRequest) => Effect.Effect<SessionReply, ExecutorFailure>;
};

type Anchor = { readonly generation: string; readonly loaderId: string; readonly context: string };

const ContextCreated = Schema.Struct({ context: Schema.Struct({ id: Schema.Number, uniqueId: Schema.String }) });

const isContext = Schema.is(ContextCreated);

const PageOutcomeSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("reply"), status: Schema.Number, headers: Schema.Record(Schema.String, Schema.String), body: Schema.String }),
  Schema.Struct({ kind: Schema.Literals(["originDenied", "redirected", "ceiling"]) }),
  Schema.Struct({ kind: Schema.Literal("cookie"), name: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("failed"), message: Schema.String }),
]);

const decodeOutcome = Schema.decodeUnknownOption(PageOutcomeSchema);

const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

const lost = (account: string) => (failure: BrowserFailure) => (failure._tag === "Refused" ? new SessionChanged({ account }) : new SessionUnavailable({ account }));

const originOf = (url: string) => {
  try {
    return new URL(url).origin;
  } catch {
    return undefined;
  }
};

const subjectAt = (value: unknown, path: ReadonlyArray<string>): string | undefined => {
  let current = value;
  for (const key of path) {
    if (typeof current !== "object" || current === null || !(key in current)) return undefined;
    current = Reflect.get(current, key);
  }
  return typeof current === "string" ? current : undefined;
};

export const bindAppChrome = (binding: Binding): Effect.Effect<AppChromeExecutor, SessionChanged | SessionUnavailable> =>
  Effect.gen(function* () {
    const { account } = binding;
    const unavailable = new SessionUnavailable({ account });
    const changed = new SessionChanged({ account });
    const ceiling = binding.bodyCeiling ?? ceilings.bodyBytes;
    const session: Session = yield* Effect.mapError(attach(binding.generation, binding.target), () => unavailable);
    const frame = (yield* Effect.mapError(session.send("Page.getFrameTree", {}), lost(account))).frameTree.frame;
    if (originOf(frame.url) !== binding.origin) return yield* unavailable;
    const created = yield* session
      .after(
        Effect.andThen(session.send("Runtime.enable", {}), session.send("Page.createIsolatedWorld", { frameId: frame.id, worldName: "ownmcp" })),
        "Runtime.executionContextCreated",
        (params, world) => isContext(params) && params.context.id === world.executionContextId,
        Duration.seconds(5),
      )
      .pipe(Effect.mapError(() => unavailable));
    if (!isContext(created)) return yield* unavailable;
    const anchor: Anchor = { generation: binding.generation.directory, loaderId: frame.loaderId, context: created.context.uniqueId };

    const inPage = (request: PageRequest, operation: string) =>
      Effect.gen(function* () {
        const evaluated = yield* Effect.mapError(
          session.send("Runtime.evaluate", { expression: expressionOf(request), uniqueContextId: anchor.context, awaitPromise: true, returnByValue: true }, Duration.seconds(60)),
          lost(account),
        );
        if (evaluated.exceptionDetails !== undefined) return yield* new ReplyLost({ operation });
        return yield* Option.match(decodeOutcome(evaluated.result.value), { onNone: () => Effect.fail(new ReplyLost({ operation })), onSome: (outcome): Effect.Effect<PageOutcome> => Effect.succeed(outcome) });
      });

    const authority = Effect.gen(function* () {
      const current = yield* binding.current;
      if (Option.isNone(current)) return yield* unavailable;
      if (current.value.directory !== anchor.generation) return yield* changed;
      const now = (yield* Effect.mapError(session.send("Page.getFrameTree", {}), lost(account))).frameTree.frame;
      if (now.loaderId !== anchor.loaderId || originOf(now.url) !== binding.origin) return yield* changed;
    });

    const proved = Effect.gen(function* () {
      const outcome = yield* inPage({ origin: binding.origin, method: "GET", url: binding.proof.url, body: undefined, headers: {}, cookieHeaders: {}, ceiling }, "proof");
      if (outcome.kind !== "reply" || outcome.status !== 200) return yield* changed;
      const subject = Option.map(decodeJson(outcome.body), (value) => subjectAt(value, binding.proof.subject));
      if (Option.getOrUndefined(subject) !== binding.subject) return yield* changed;
    }).pipe(Effect.catchTag("ReplyLost", () => Effect.fail(changed)));

    const cookieFailure = (name: string, operation: string) =>
      Effect.flatMap(Effect.mapError(session.send("Network.getCookies", { urls: [binding.origin] }), lost(account)), ({ cookies }) =>
        Effect.fail(cookies.some((cookie) => cookie.name === name && cookie.httpOnly) ? new UpstreamChanged({ operation }) : unavailable),
      );

    const dispatch = (request: SessionRequest, effect: "read" | "write") =>
      Effect.gen(function* () {
        if (request.account !== account) return yield* changed;
        yield* authority;
        yield* proved;
        const outcome = yield* inPage(
          {
            origin: binding.origin,
            method: request.method,
            url: request.url,
            body: request.body,
            headers: request.headers ?? {},
            cookieHeaders: request.cookieHeaders ?? {},
            ceiling,
          },
          request.operation,
        );
        switch (outcome.kind) {
          case "originDenied":
            return yield* new OriginDenied({ operation: request.operation });
          case "redirected":
            return yield* new Redirected({ operation: request.operation });
          case "ceiling":
            return yield* new CeilingReached({ operation: request.operation, ceiling: "body" });
          case "cookie":
            return yield* cookieFailure(outcome.name, request.operation);
          case "failed":
            return yield* new ReplyLost({ operation: request.operation });
          case "reply":
            if (effect === "read") yield* proved;
            return { status: outcome.status, headers: outcome.headers, body: outcome.body } satisfies SessionReply;
        }
      });

    return {
      read: (request) => dispatch(request, "read"),
      write: (request) => dispatch(request, "write"),
    } satisfies AppChromeExecutor;
  });
