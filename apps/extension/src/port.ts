import { cut, decode, decodeValue, isPart, maxFrameBytes, newGeneration, openExtensionPort, openReceiver, protocolVersion, type Side, ToDesktop, ToExtension, VersionUnknown } from "@ownmcp.dev/protocol/companion";
import { Clock, Deferred, Duration, Effect, FiberSet, Result } from "effect";
import type { Access, Released } from "./access.ts";
import { type Browser, isPosted } from "./browser.ts";
import { maxOutstanding, type Request, type Serve } from "./request.ts";
import type { Link } from "./state.ts";
import type { Update } from "./update.ts";

export const hostName = "dev.ownmcp.companion";

const ownTags = ["status", "request"];

const neededTags = ["grantOrigin", "recordStart", "recordFrame", "recordStop"];

const knownTags = new Set<string>([...ToDesktop.members, ...ToExtension.members].map(({ fields }) => fields.tag.literal));

const provenAfter = Duration.toMillis(Duration.seconds(25));

const behind = (serves: ReadonlySet<string>): Side | null => {
  if ([...serves].some((tag) => !knownTags.has(tag))) return "extension";
  return neededTags.every((tag) => serves.has(tag)) ? null : "desktop";
};

export type Ended = "closed" | "proven" | "versionUnknown";

type Worker = { readonly browser: Browser; readonly access: Access; readonly update: Update; readonly show: (link: Partial<Link>) => void; readonly serving: () => Serve };

type Unaddressed<M> = M extends ToDesktop ? Omit<M, "version" | "direction" | "generation"> : never;

export const openPort = ({ browser, access, update, show, serving }: Worker): Effect.Effect<Ended> =>
  Effect.gen(function* () {
    const generation = newGeneration();
    const clock = yield* Clock.Clock;
    const ended = yield* Deferred.make<"closed" | "versionUnknown">();
    const run = yield* FiberSet.makeRuntime<never, void, never>();
    const requests = yield* FiberSet.make<void, never>();
    const runRequest = yield* FiberSet.runtime(requests)();
    const incoming = openExtensionPort(generation);
    const parts = openReceiver("extension", generation);
    const serve = serving();
    const told = new Set<string>();
    let isCaughtUp = false;
    let serves: ReadonlySet<string> = new Set();
    let readySince: number | undefined;
    let isProven = false;
    let transfer = 0;
    let outstanding = 0;

    const end = (how: "closed" | "versionUnknown") => void Deferred.doneUnsafe(ended, Effect.succeed(how));

    const native = yield* Effect.acquireRelease(
      Effect.sync(() => browser.runtime.connectNative(hostName)),
      (port) => Effect.sync(() => port.disconnect()),
    );

    const post = (message: Unaddressed<ToDesktop>) => {
      transfer += 1;
      return Result.match(cut({ version: protocolVersion, direction: "toDesktop", generation, ...message }, maxFrameBytes.toDesktop, transfer), {
        onFailure: () => false,
        onSuccess: (envelopes) => {
          if (!envelopes.every((envelope) => isPosted(native, envelope))) end("closed");
          return true;
        },
      });
    };

    const tell = ({ origins }: Released) => {
      if (readySince === undefined || !serves.has("grantOrigin")) return;
      const fresh = [...origins].filter((origin) => !isCaughtUp || !told.has(origin));
      const gone = [...told].filter((origin) => !origins.has(origin));
      isCaughtUp = true;
      for (const origin of fresh) {
        told.add(origin);
        post({ tag: "grantOrigin", kind: "note", origin, granted: true });
      }
      for (const origin of gone) {
        told.delete(origin);
        post({ tag: "grantOrigin", kind: "note", origin, granted: false });
      }
    };

    const prove = () => {
      if (readySince !== undefined && clock.currentTimeMillisUnsafe() - readySince >= provenAfter) isProven = true;
    };

    const take = (request: Request) => {
      if (readySince === undefined) return;
      if (outstanding >= maxOutstanding) return end("closed");
      const { id } = request;
      outstanding += 1;
      update.enter();
      const answer = Effect.map(serve(request, clock.currentTimeMillisUnsafe()), (outcome) => {
        if (!post({ tag: "request", kind: "answer", id, outcome })) post({ tag: "request", kind: "answer", id, outcome: { kind: "failed" } });
      });
      const leave = Effect.sync(() => {
        outstanding -= 1;
        update.leave();
      });
      runRequest(Effect.ensuring(answer, leave));
    };

    const receive = (value: unknown) =>
      Result.gen(function* () {
        if (!isPart(value)) return yield* incoming.accept(yield* decodeValue("extension", value));
        const whole = yield* parts.take(value);
        return whole === undefined ? undefined : yield* incoming.accept(yield* decode("extension", whole));
      });

    native.onDisconnect.addListener(() => {
      void browser.runtime.lastError;
      end("closed");
    });

    native.onMessage.addListener((value) => {
      if (Deferred.isDoneUnsafe(ended)) return;
      const received = receive(value);
      if (Result.isFailure(received)) {
        if (!(received.failure instanceof VersionUnknown)) return;
        show({ connection: "unavailable", update: received.failure.received > protocolVersion ? "extension" : "desktop" });
        return end("versionUnknown");
      }
      const message = received.success;
      if (message?.tag === "request") return take(message);
      if (message?.tag !== "status") return;
      serves = new Set(message.serves);
      if (message.engine === "ready") {
        if (readySince === undefined) isCaughtUp = false;
        readySince ??= clock.currentTimeMillisUnsafe();
        run(Effect.map(access.read, tell));
      } else {
        prove();
        readySince = undefined;
        run(FiberSet.clear(requests));
      }
      show({ connection: message.engine, update: behind(serves) });
    });

    yield* access.onChange(tell);
    yield* Effect.addFinalizer(() => Effect.sync(() => show({ connection: "unavailable" })));
    post({ tag: "status", kind: "note", serves: ownTags });
    const how = yield* Deferred.await(ended);
    prove();
    return how === "closed" && isProven ? "proven" : how;
  }).pipe(Effect.scoped);
