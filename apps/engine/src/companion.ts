import {
  cut,
  decode,
  decodeValue,
  type EncodeFailure,
  type Envelope,
  frame,
  frames,
  FirstMessageRefused,
  isPart,
  maxFrameBytes,
  maxMessageBytes,
  openDesktopPort,
  openReceiver,
  parse,
  protocolVersion,
  type Receiver,
  type RequestOutcome,
  type ToDesktop,
  type ToExtension,
  VersionUnknown,
} from "@ownmcp.dev/protocol/companion";
import { said } from "@ownmcp.dev/core/log";
import { Context, Deferred, Effect, Layer, Option, Queue, Result, Schema, Scope, Stream, SubscriptionRef } from "effect";
import { limitedConnection } from "./log.ts";
import type { Duplex } from "./session.ts";

const maxLinks = 16;

const firstMessageWithin = "10 seconds";

const farewellWithin = "500 millis";

const servedTags = ["status", "request", "grantOrigin", "recordStart", "recordFrame", "recordStop"];

type Taken<T extends ToDesktop["tag"]> = Extract<ToDesktop, { readonly tag: T }>;

type Answered<T extends ToExtension["tag"]> = Extract<ToExtension, { readonly tag: T; readonly kind: "answer" }>["outcome"];

export type RecordingSink = {
  readonly start: (message: Taken<"recordStart">) => Effect.Effect<Answered<"recordStart">>;
  readonly frame: (message: Taken<"recordFrame">) => Effect.Effect<void>;
  readonly stop: (message: Taken<"recordStop">) => Effect.Effect<Answered<"recordStop">>;
  readonly portEnded: (generation: string) => Effect.Effect<void>;
};

export const RecordingSink = Context.Reference<RecordingSink>("ownmcp/engine/RecordingSink", {
  defaultValue: () => ({
    start: () => Effect.succeed({ kind: "refused", reason: "unavailable" }),
    frame: () => Effect.void,
    stop: () => Effect.succeed({ kind: "lost", reason: "unavailable" }),
    portEnded: () => Effect.void,
  }),
});

export class PortLost extends Schema.TaggedError<PortLost>()("PortLost", { handedOver: Schema.Boolean }) {}

type Addressed = "version" | "direction" | "generation";

type Unaddressed<M> = M extends ToExtension ? Omit<M, Addressed> : never;

export type RequestCall = Omit<Extract<ToExtension, { readonly tag: "request" }>, Addressed | "tag" | "kind" | "id">;

export type CompanionPort = {
  readonly generation: string;
  readonly serves: ReadonlySet<string>;
  readonly origins: ReadonlySet<string>;
  readonly ended: Effect.Effect<void>;
  readonly request: (call: RequestCall) => Effect.Effect<RequestOutcome, PortLost | EncodeFailure>;
};

export type Companions = {
  readonly take: (duplex: Duplex, origin: string) => Effect.Effect<void>;
  readonly ports: Effect.Effect<ReadonlyArray<CompanionPort>>;
  readonly changes: Stream.Stream<ReadonlyArray<CompanionPort>>;
};

export const Companions = Context.Reference<Companions>("ownmcp/engine/Companions", {
  defaultValue: () => ({ take: ({ destroy }) => Effect.sync(destroy), ports: Effect.succeed([]), changes: Stream.make([]) }),
});

type Written = { envelopes: ReadonlyArray<Envelope>; handedOver: boolean; readonly done: Deferred.Deferred<void> };

const makeLine = (duplex: Duplex) =>
  Effect.gen(function* () {
    const line = yield* Queue.unbounded<Written>();
    let transfer = 0;
    const write = (message: Written) =>
      Effect.gen(function* () {
        const { envelopes } = message;
        for (const [index, envelope] of envelopes.entries()) {
          if (index === envelopes.length - 1) message.handedOver = true;
          yield* Effect.tryPromise(() => duplex.write(frame(envelope)));
        }
        yield* Deferred.succeed(message.done, undefined);
      });
    return {
      put: (generation: string, message: Unaddressed<ToExtension>) => {
        transfer += 1;
        return Result.map(cut({ version: protocolVersion, direction: "toExtension", generation, ...message }, maxFrameBytes.toExtension, transfer), (envelopes) => {
          const written: Written = { envelopes, handedOver: false, done: Deferred.makeUnsafe<void>() };
          Queue.offerUnsafe(line, written);
          return written;
        });
      },
      writing: Effect.forever(Effect.flatMap(Queue.take(line), write)),
    };
  });

type Shared = {
  readonly isLive: (generation: string) => boolean;
  readonly opened: (port: CompanionPort) => Effect.Effect<void>;
  readonly changed: Effect.Effect<void>;
  readonly closed: (port: CompanionPort) => Effect.Effect<void>;
};

type Link = { readonly run: Effect.Effect<void>; readonly farewell: Effect.Effect<void>; readonly destroy: () => void };

const makeLink = (duplex: Duplex, shared: Shared): Effect.Effect<Link> =>
  Effect.gen(function* () {
    const sink = yield* RecordingSink;
    const line = yield* makeLine(duplex);
    const opened = yield* Deferred.make<void>();
    const ended = yield* Deferred.make<void>();
    const incoming = openDesktopPort();
    const waiting = new Map<number, Deferred.Deferred<RequestOutcome>>();
    let port: CompanionPort | undefined;
    let parts: Receiver | undefined;
    let serves: ReadonlySet<string> = new Set();
    let origins: ReadonlySet<string> = new Set();
    let lastId = 0;

    const put = (generation: string, message: Unaddressed<ToExtension>) => Effect.orDie(Effect.suspend(() => Effect.fromResult(line.put(generation, message))));

    const say = (generation: string, message: Unaddressed<ToExtension>) => Effect.flatMap(put(generation, message), ({ done }) => Effect.raceFirst(Deferred.await(done), Deferred.await(ended)));

    const status = (engine: "ready" | "unavailable") => ({ tag: "status", kind: "note", serves: servedTags, engine }) as const;

    const request = (generation: string) => (call: RequestCall) =>
      Effect.acquireUseRelease(
        Effect.suspend(() => {
          if (Deferred.isDoneUnsafe(ended)) return Effect.fail(new PortLost({ handedOver: false }));
          lastId += 1;
          const id = lastId;
          return Effect.map(Effect.fromResult(line.put(generation, { ...call, tag: "request", kind: "call", id })), (written) => {
            const answer = Deferred.makeUnsafe<RequestOutcome>();
            waiting.set(id, answer);
            return { id, written, answer };
          });
        }),
        ({ written, answer }) => Effect.raceFirst(Deferred.await(answer), Effect.andThen(Deferred.await(ended), Effect.suspend(() => Effect.fail(new PortLost({ handedOver: written.handedOver }))))),
        ({ id, written }) =>
          Effect.sync(() => {
            waiting.delete(id);
            written.envelopes = [];
          }),
      );

    const open = (generation: string) =>
      Effect.gen(function* () {
        if (shared.isLive(generation)) return false;
        parts = openReceiver("desktop", generation);
        const own: CompanionPort = {
          generation,
          get serves() {
            return serves;
          },
          get origins() {
            return origins;
          },
          ended: Deferred.await(ended),
          request: request(generation),
        };
        port = own;
        yield* Deferred.succeed(opened, undefined);
        yield* put(generation, status("ready"));
        yield* shared.opened(own);
        return true;
      });

    const act = (message: ToDesktop): Effect.Effect<boolean> => {
      switch (message.tag) {
        case "status":
          serves = new Set(message.serves);
          return port === undefined ? open(message.generation) : Effect.as(shared.changed, true);
        case "grantOrigin":
          origins = message.granted ? new Set([...origins, message.origin]) : new Set([...origins].filter((origin) => origin !== message.origin));
          return Effect.as(shared.changed, true);
        case "request": {
          const answer = waiting.get(message.id);
          return answer === undefined ? Effect.succeed(true) : Effect.as(Deferred.succeed(answer, message.outcome), true);
        }
        case "recordStart":
          return Effect.flatMap(sink.start(message), (outcome) => Effect.as(say(message.generation, { tag: "recordStart", kind: "answer", id: message.id, outcome }), true));
        case "recordStop":
          return Effect.flatMap(sink.stop(message), (outcome) => Effect.as(say(message.generation, { tag: "recordStop", kind: "answer", id: message.id, outcome }), true));
        case "recordFrame":
          return Effect.as(sink.frame(message), true);
      }
    };

    const received = (value: unknown) =>
      Result.gen(function* () {
        if (!isPart(value)) return yield* incoming.accept(yield* decodeValue("desktop", value));
        if (parts === undefined) return yield* Result.fail(new FirstMessageRefused({}));
        const whole = yield* parts.take(value);
        return whole === undefined ? undefined : yield* incoming.accept(yield* decode("desktop", whole));
      });

    const refused = (reason: string) => Effect.as(Effect.logWarning(`The link of a browser extension is closed: ${reason}`), false);

    const take = (payload: Uint8Array): Effect.Effect<boolean> => {
      const value = parse(payload);
      if (Result.isFailure(value)) return refused(value.failure._tag);
      const taken = received(value.success);
      if (Result.isSuccess(taken)) return taken.success === undefined ? Effect.succeed(true) : act(taken.success);
      const { failure } = taken;
      if (failure instanceof VersionUnknown) return Effect.andThen(failure.generation === undefined ? Effect.void : say(failure.generation, status("unavailable")), refused(failure._tag));
      return port === undefined ? refused(failure._tag) : Effect.succeed(true);
    };

    const reading = Stream.fromReadableStream({ evaluate: () => duplex.readable, onError: () => said`The link of a browser extension failed.` }).pipe(
      frames(maxMessageBytes),
      Stream.runForEachWhile(take),
      Effect.catch((failure) => ("_tag" in failure ? refused(failure._tag) : Effect.void)),
    );

    const silent = Effect.flatMap(Effect.timeoutOption(Deferred.await(opened), firstMessageWithin), (first) => (Option.isNone(first) ? refused("no first message") : Effect.never));

    const close = Effect.suspend(() => {
      duplex.destroy();
      const own = port;
      return own === undefined ? Deferred.succeed(ended, undefined) : shared.closed(own).pipe(Effect.andThen(Deferred.succeed(ended, undefined)), Effect.andThen(sink.portEnded(own.generation)));
    });

    return {
      run: Effect.ensuring(Effect.raceAllFirst([reading, Effect.ignore(line.writing), silent]), close),
      farewell: Effect.suspend(() => (port === undefined ? Effect.void : say(port.generation, status("unavailable")))),
      destroy: duplex.destroy,
    };
  });

export const layerCompanions = (own: string | undefined) =>
  Layer.effect(Companions)(
    Effect.gen(function* () {
      const scope = yield* Scope.fork(yield* Effect.scope);
      const ports = yield* SubscriptionRef.make<ReadonlyArray<CompanionPort>>([]);
      const links = new Set<Link>();
      let stopping = false;
      const shared: Shared = {
        isLive: (generation) => SubscriptionRef.getUnsafe(ports).some((port) => port.generation === generation),
        opened: (port) => SubscriptionRef.update(ports, (held) => [port, ...held]),
        changed: SubscriptionRef.update(ports, (held) => [...held]),
        closed: (port) => SubscriptionRef.update(ports, (held) => held.filter((other) => other !== port)),
      };
      yield* Effect.addFinalizer(() =>
        Effect.gen(function* () {
          stopping = true;
          yield* Effect.timeoutOption(Effect.forEach([...links], ({ farewell }) => farewell, { concurrency: "unbounded", discard: true }), farewellWithin);
          for (const { destroy } of links) destroy();
        }),
      );
      return {
        take: (duplex, origin) =>
          Effect.gen(function* () {
            const link = origin === own ? yield* makeLink(duplex, shared) : undefined;
            if (link === undefined || stopping || links.size >= maxLinks) return duplex.destroy();
            links.add(link);
            const run = Effect.ensuring(
              link.run,
              Effect.sync(() => links.delete(link)),
            );
            yield* Effect.forkIn(limitedConnection(run), scope);
          }),
        ports: SubscriptionRef.get(ports),
        changes: SubscriptionRef.changes(ports),
      };
    }),
  );
