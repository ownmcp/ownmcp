import type { Registration } from "@ownmcp.dev/contracts/grant";
import { ArrivedCall, arriving } from "@ownmcp.dev/core/call-order";
import { CurrentCall, type ListenRefusal, type Listens, openEndedMethods, type Updates, urisIn } from "@ownmcp.dev/front/leaving";
import { type Front, type HttpFace, maxOpenRequests, openHttp } from "@ownmcp.dev/front/server";
import { Context, Deferred, type Duration, Effect, Exit, Option, RcMap, References, Result, Scope, Semaphore, Stream } from "effect";
import { HttpServerRequest, HttpServerResponse } from "effect/http";
import { CurrentCarrier } from "../events/authority.ts";
import { tailscale } from "../profiles.ts";
import { readBody, refusedListen, unauthorized, unavailable } from "./checks.ts";
import { ownedUpdates } from "./owned-listen.ts";
import { type AnswerCarrier, answerCarrier, type OwnedBody, ownBody } from "./owned-body.ts";

export type Bearer = { readonly registration: Registration; readonly family: string; readonly generation: number; readonly token: string; readonly expiresAt: number };

export type Standing = "current" | "ended" | "unknown";

export type Ending = { readonly grace: Duration.Input; readonly refusals: Duration.Input };

export type Options = {
  readonly origin: string;
  readonly frontOf: (registration: Registration, cut: Effect.Effect<void>) => Effect.Effect<Front, never, Scope.Scope>;
  readonly standingOf: (bearer: Bearer) => Standing;
  readonly bodyWithin: Duration.Input;
};

type Answer = Effect.Effect<HttpServerResponse.HttpServerResponse, unknown, Scope.Scope>;

export type Registries = {
  readonly answer: (request: HttpServerRequest.HttpServerRequest, bearer: Bearer) => Answer;
  readonly registrations: () => ReadonlyArray<Registration>;
  readonly endListens: (registration: Registration) => Effect.Effect<void>;
  readonly cutStored: (registration: Registration, scope: "answers" | "answersAndListens") => Effect.Effect<void>;
  readonly end: (registration: Registration, ending: Ending) => Effect.Effect<Effect.Effect<void>>;
  readonly refuse: Effect.Effect<void>;
  readonly close: (ending: Ending) => Effect.Effect<void>;
};

type Signal = Deferred.Deferred<void>;

type Request = { readonly scope: Scope.Closeable; readonly done: Signal; readonly listenEnd: Signal | undefined; readonly bearer: Bearer; admitted: boolean; leaving: AnswerCarrier | undefined };

type Served = { readonly face: HttpFace; readonly listens: Listens | undefined };

type Registry = {
  readonly registration: Registration;
  readonly scope: Scope.Closeable;
  readonly face: Deferred.Deferred<Served>;
  readonly places: Semaphore.Semaphore;
  readonly requests: Set<Request>;
  readonly cut: Signal;
  readonly closing: Signal;
  readonly closed: Signal;
};

export const maxOpenListens = 100;

const silentWithin = "500 millis";

export const atOnce: Ending = { grace: 0, refusals: 0 };

const fire = (signal: Signal) => void Deferred.doneUnsafe(signal, Exit.void);

const isFired = (signal: Signal | undefined) => signal !== undefined && Deferred.isDoneUnsafe(signal);

const isSame = (one: Registration, other: Registration) => one.issuer === other.issuer && one.clientId === other.clientId;

const inOneStep = Effect.provideService(References.PreventSchedulerYield, true);

const isListen = ({ headers }: HttpServerRequest.HttpServerRequest) => openEndedMethods.has(headers["mcp-method"] ?? "");

const doneOf = (requests: ReadonlyArray<Request>) => Effect.forEach(requests, ({ done }) => Deferred.await(done), { concurrency: "unbounded", discard: true });

const closeRequests = (requests: Iterable<Request>) => Effect.forEach([...requests], ({ scope }) => Scope.close(scope, Exit.void), { concurrency: "unbounded", discard: true });

const sourceOf = ({ body }: HttpServerResponse.HttpServerResponse, end: Signal | undefined, isHeld: () => boolean) =>
  Effect.gen(function* () {
    if (body._tag === "Uint8Array") return isHeld() ? body.body : undefined;
    if (body._tag !== "Stream") return undefined;
    return Stream.toReadableStreamWith(end === undefined ? body.stream : Stream.interruptWhen(body.stream, Deferred.await(end)), yield* Effect.context<never>());
  });

export const makeRegistries = ({ origin, frontOf, standingOf, bodyWithin }: Options): Effect.Effect<Registries, never, Scope.Scope> =>
  Effect.gen(function* () {
    const context = yield* Effect.context<never>();
    const held = new Set<Registry>();
    const refusing: Signal = Deferred.makeUnsafe();

    const built = ({ registration, scope, cut }: Registry) =>
      Effect.flatMap(frontOf(registration, Deferred.await(cut)), (front) => Effect.map(openHttp(front, [origin]), (face): Served => ({ face, listens: front.listens }))).pipe(Effect.updateContext((_: Context.Context<never>) => Context.add(context, Scope.Scope, scope)));

    const started = (registration: Registration) =>
      Effect.gen(function* () {
        const registry: Registry = {
          registration,
          scope: yield* Scope.make(),
          face: Deferred.makeUnsafe(),
          places: Semaphore.makeUnsafe(maxOpenRequests),
          requests: new Set(),
          cut: Deferred.makeUnsafe(),
          closing: Deferred.makeUnsafe(),
          closed: Deferred.makeUnsafe(),
        };
        held.add(registry);
        const build = Effect.flatMap(Effect.exit(built(registry)), (face) => Effect.andThen(Deferred.done(registry.face, face), Exit.isSuccess(face) ? Effect.void : closing(registry, atOnce)));
        yield* Effect.forkIn(build, registry.scope);
        return registry;
      });

    const registries = yield* RcMap.make({ lookup: started, idleTimeToLive: "Infinity" });

    const steps = (registry: Registry, { grace, refusals }: Ending) =>
      Effect.gen(function* () {
        const { requests, scope, cut, closed } = registry;
        for (const { listenEnd } of requests) if (listenEnd !== undefined) fire(listenEnd);
        const calls = [...requests].filter(({ listenEnd }) => listenEnd === undefined);
        const inTime = yield* Effect.timeoutOption(doneOf(calls), grace);
        if (Option.isNone(inTime)) fire(cut);
        yield* Effect.timeoutOption(doneOf([...requests]), refusals);
        yield* closeRequests(requests);
        yield* Scope.close(scope, Exit.void);
        held.delete(registry);
        fire(closed);
      });

    const closing = (registry: Registry, ending: Ending): Effect.Effect<void> =>
      Effect.suspend(() => {
        if (isFired(registry.closing)) return Effect.void;
        fire(registry.closing);
        return Effect.andThen(RcMap.invalidate(registries, registry.registration), Effect.forkDetach(steps(registry, ending)));
      }).pipe(inOneStep, Effect.uninterruptible, Effect.asVoid);

    const heldOf = (registration: Registration) => [...held].filter((registry) => isSame(registry.registration, registration));

    const endAll = (registries: ReadonlyArray<Registry>, ending: Ending) =>
      Effect.as(
        Effect.forEach(registries, (registry) => closing(registry, ending), { discard: true }),
        Effect.forEach(registries, ({ closed }) => Deferred.await(closed), { concurrency: "unbounded", discard: true }),
      );

    const endListen = ({ scope }: Registry, { listenEnd, scope: own }: Request) => {
      if (listenEnd === undefined || isFired(listenEnd)) return Effect.void;
      fire(listenEnd);
      return Effect.asVoid(Effect.forkIn(Effect.delay(Scope.close(own, Exit.void), silentWithin), scope));
    };

    const entered = (registry: Registry, request: HttpServerRequest.HttpServerRequest, bearer: Bearer, scope: Scope.Closeable) =>
      Effect.gen(function* () {
        const own: Request = { scope, done: Deferred.makeUnsafe(), listenEnd: isListen(request) ? Deferred.makeUnsafe() : undefined, bearer, admitted: false, leaving: undefined };
        registry.requests.add(own);
        yield* Scope.addFinalizer(
          scope,
          Effect.sync(() => {
            registry.requests.delete(own);
            fire(own.done);
          }),
        );
        const listens = [...registry.requests].filter(({ listenEnd }) => listenEnd !== undefined && !isFired(listenEnd));
        const [oldest] = listens;
        if (oldest !== undefined && listens.length > maxOpenListens) yield* endListen(registry, oldest);
        return own;
      });

    const place = ({ places }: Registry) => Effect.acquireRelease(Semaphore.take(places, 1), () => Semaphore.release(places, 1), { interruptible: true });

    const answer = (request: HttpServerRequest.HttpServerRequest, bearer: Bearer): Answer =>
      Effect.gen(function* () {
        const scope = yield* Scope.make();
        let owned: OwnedBody | undefined;
        yield* Effect.addFinalizer((exit) => (owned === undefined ? Scope.close(scope, exit) : Effect.void));
        const lost = Effect.sync(() => (standingOf(bearer) === "ended" ? unauthorized(origin, "invalid_token") : unavailable));
        const { issuer, clientId } = bearer.registration;
        const taken = yield* Effect.suspend(() =>
          !isFired(refusing) && standingOf(bearer) === "current"
            ? Effect.flatMap(Scope.provide(RcMap.get(registries, { issuer, clientId }), scope), (registry) => Effect.map(entered(registry, request, bearer, scope), (own) => Option.some({ registry, own })))
            : Effect.succeedNone,
        ).pipe(inOneStep);
        if (Option.isNone(taken)) return yield* lost;
        const { registry, own } = taken.value;
        const arrived = own.listenEnd === undefined ? yield* Scope.provide(arriving, scope) : undefined;
        const ready = Effect.gen(function* () {
          const { face, listens } = yield* Deferred.await(registry.face);
          if (own.listenEnd === undefined) yield* Scope.provide(place(registry), scope);
          return { face, listens, refusal: yield* readBody(request, bodyWithin) };
        });
        const left = Effect.raceAllFirst([refusing, registry.closing, ...(own.listenEnd === undefined ? [] : [own.listenEnd])].map(Deferred.await));
        const reached = yield* Effect.raceFirst(Effect.asSome(ready), Effect.as(left, Option.none()));
        if (Option.isNone(reached)) return yield* lost;
        const { face, listens, refusal } = reached.value;
        if (Option.isSome(refusal)) return refusal.value;
        const admitted = yield* Effect.sync(() => {
          own.admitted = ![refusing, registry.closing, own.listenEnd].some(isFired) && standingOf(bearer) === "current";
          return own.admitted;
        });
        if (!admitted) return yield* lost;
        const leaving = answerCarrier(tailscale(bearer.registration), ...(own.listenEnd === undefined ? [] : [0]));
        own.leaving = leaving;
        yield* Scope.addFinalizer(scope, Effect.sync(leaving.end));
        const subscription = `listen:${crypto.randomUUID()}`;
        const listening = Effect.gen(function* () {
          const uris = own.listenEnd === undefined || listens === undefined ? [] : urisIn(yield* request.text);
          if (listens === undefined || uris.length === 0) return Result.succeed(undefined);
          return Result.map(yield* Scope.provide(listens({ subscription, uris }), scope), (updates) => (uris.some(updates.owns) ? updates : undefined));
        });
        const listened: Result.Result<Updates | undefined, ListenRefusal> = yield* Effect.provideService(listening, CurrentCarrier, leaving.carrier);
        if (Result.isFailure(listened)) return refusedListen(yield* request.text, listened.failure);
        const response = yield* face.pipe(Effect.provideService(HttpServerRequest.HttpServerRequest, request), Effect.provideService(CurrentCall, leaving.call), Effect.provideService(ArrivedCall, arrived), Effect.provideService(CurrentCarrier, leaving.carrier), Scope.provide(scope));
        const given = yield* sourceOf(response, own.listenEnd, leaving.isHeld);
        const source = given instanceof ReadableStream && listened.success !== undefined ? given.pipeThrough(ownedUpdates(subscription, listened.success, Effect.runForkWith(context))) : given;
        const { body } = response;
        if (source === undefined || body._tag === "Empty") return response;
        owned = ownBody(source, {
          admits: () => (own.listenEnd === undefined && !leaving.isHeld()) || standingOf(bearer) === "current",
          isHeld: leaving.isHeld,
          over: () => {
            leaving.end();
            Effect.runForkWith(context)(Scope.close(scope, Exit.void));
          },
        });
        yield* Scope.addFinalizer(scope, Effect.sync(owned.cut));
        leaving.opened(owned);
        if (request.source instanceof Request) {
          if (request.source.signal.aborted) owned.left();
          else request.source.signal.addEventListener("abort", owned.left, { once: true });
        }
        return HttpServerResponse.raw(owned.body, { status: response.status, headers: response.headers, contentType: body.contentType });
      });

    return {
      answer,
      registrations: () => [...held].map(({ registration }) => registration),
      endListens: (registration) =>
        Effect.suspend(() =>
          Effect.forEach(
            heldOf(registration).flatMap((registry) => [...registry.requests].filter(({ admitted }) => admitted).map((request) => ({ registry, request }))),
            ({ registry, request }) => endListen(registry, request),
            { discard: true },
          ),
        ),
      cutStored: (registration, scope) =>
        Effect.suspend(() =>
          Effect.forEach(
            heldOf(registration).flatMap(({ requests }) => [...requests].flatMap(({ bearer, leaving, listenEnd }) => (leaving !== undefined && ((scope === "answersAndListens" && listenEnd !== undefined) || leaving.isHeld()) && standingOf(bearer) !== "current" ? [leaving.carrier] : []))),
            ({ cut }) => cut,
            { discard: true },
          ),
        ),
      end: (registration, ending) => Effect.suspend(() => endAll(heldOf(registration), ending)),
      refuse: Effect.suspend(() => {
        fire(refusing);
        return Effect.forEach([...held].flatMap((registry) => [...registry.requests].map((request) => ({ registry, request }))), ({ registry, request }) => endListen(registry, request), { discard: true });
      }),
      close: (ending) =>
        Effect.suspend(() => {
          fire(refusing);
          return Effect.flatten(endAll([...held], ending));
        }),
    };
  });
