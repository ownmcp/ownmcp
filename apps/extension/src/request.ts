import { maxBodyBytes, type OutcomeOnlyBeforeDocumentPortHasRequest, outcomeWhenDocumentPortCloses, RequestOutcome, type ToExtension } from "@ownmcp.dev/protocol/companion";
import { Clock, Deferred, Duration, Effect, Exit, Option, Result, Schema, Scope, Semaphore } from "effect";
import { type Access, originOf } from "./access.ts";
import { type Browser, isPosted, type Port, type Tab } from "./browser.ts";
import { type Asked, endpoint } from "./endpoint.ts";
import type { Seats } from "./seats.ts";
import type { OwnTabs } from "./tabs.ts";

export type Request = Extract<ToExtension, { readonly tag: "request" }>;

export const maxRunning = 8;

export const maxWaiting = 64;

export const maxOutstanding = maxRunning + maxWaiting;

export const openTabLimit = Duration.seconds(2);

export const ownTabLimit = Duration.seconds(10);

const longestLimit = 2 ** 31 - 1;

const mainFrame = 0;

type Reached = { readonly port: Port; readonly answered: Deferred.Deferred<unknown>; readonly closed: Deferred.Deferred<void> };

type Found = Reached & { readonly tab: number; readonly document: string };

export type DocumentPorts = {
  readonly take: (port: Port) => boolean;
  readonly awaited: (token: string) => Effect.Effect<Deferred.Deferred<Reached>, never, Scope.Scope>;
};

export const openDocumentPorts = (): DocumentPorts => {
  const waiting = new Map<string, (reached: Reached) => void>();
  return {
    take: (port) => {
      const arrive = waiting.get(port.name);
      if (arrive === undefined) return false;
      waiting.delete(port.name);
      const reached: Reached = { port, answered: Deferred.makeUnsafe(), closed: Deferred.makeUnsafe() };
      port.onMessage.addListener((message) => void Deferred.doneUnsafe(reached.answered, Effect.succeed(message)));
      port.onDisconnect.addListener(() => void Deferred.doneUnsafe(reached.closed, Effect.void));
      arrive(reached);
      return true;
    },
    awaited: (token) =>
      Effect.map(
        Effect.acquireRelease(
          Effect.sync(() => {
            const arrival = Deferred.makeUnsafe<Reached>();
            const taken: { port?: Port } = {};
            waiting.set(token, (reached) => {
              taken.port = reached.port;
              Deferred.doneUnsafe(arrival, Effect.succeed(reached));
            });
            return { arrival, taken };
          }),
          ({ taken }) =>
            Effect.sync(() => {
              waiting.delete(token);
              taken.port?.disconnect();
            }),
        ),
        ({ arrival }) => arrival,
      ),
  };
};

const decodeOutcome = Schema.decodeUnknownResult(RequestOutcome);

const isObject = Schema.is(Schema.Record(Schema.String, Schema.Unknown));

const failed = outcomeWhenDocumentPortCloses(true);

const documentGone = outcomeWhenDocumentPortCloses(false);

const settled = (answer: unknown, document: string): RequestOutcome => {
  const outcome = Result.getOrElse(decodeOutcome(isObject(answer) ? { ...answer, document } : answer), () => failed);
  return outcome.kind === "noDocument" || outcome.kind === "documentGone" ? failed : outcome;
};

const isUsable = (origin: string, isClosed: OwnTabs["isClosed"]) => (tab: Tab): tab is Tab & { readonly id: number } =>
  tab.id !== undefined && originOf(tab.url) === origin && tab.status === "complete" && !tab.discarded && !tab.frozen && !isClosed(tab.id);

const isAsleep = (tab: Tab): tab is Tab & { readonly id: number } => tab.id !== undefined && (tab.discarded || tab.frozen || tab.status === "unloaded");

export type Serve = (request: Request, arrived: number) => Effect.Effect<RequestOutcome>;

export const openServing = (browser: Browser, access: Access, ports: DocumentPorts, tabs: OwnTabs, seats: Seats): Serve => {
  const running = Semaphore.makeUnsafe(maxRunning);
  const tabOfDocument = new Map<string, number>();

  const reach = (origin: string, tab: number, document: string | undefined): Effect.Effect<Found | undefined, never, Scope.Scope> =>
    Effect.gen(function* () {
      if (!(yield* seats.enter(tab))) return undefined;
      yield* tabs.use(tab);
      const token = crypto.randomUUID();
      const arrival = yield* ports.awaited(token);
      const target = document === undefined ? { tabId: tab, frameIds: [mainFrame] } : { tabId: tab, documentIds: [document] };
      const injected = Effect.tryPromise(() => browser.scripting.executeScript({ target, injectImmediately: true, func: endpoint, args: [token] }));
      const [[injection], reached] = yield* Effect.all([injected, Deferred.await(arrival)], { concurrency: "unbounded" });
      const { sender } = reached.port;
      const fits =
        injection !== undefined &&
        sender?.id === browser.runtime.id &&
        sender.tab?.id === tab &&
        sender.frameId === mainFrame &&
        sender.documentId !== undefined &&
        sender.documentId === (document ?? injection.documentId) &&
        sender.documentLifecycle === "active" &&
        sender.origin === origin;
      if (fits) return { ...reached, tab, document: sender.documentId };
      reached.port.disconnect();
      return undefined;
    }).pipe(Effect.catch(() => Effect.succeed(undefined)));

  const goneFrom = (origin: string, tab: number): Effect.Effect<RequestOutcome> =>
    Effect.match(
      Effect.tryPromise(() => browser.tabs.get(tab)),
      { onFailure: () => documentGone, onSuccess: ({ url }) => (originOf(url) === origin ? documentGone : { kind: "originDenied" }) },
    );

  const inNamedDocument = (origin: string, document: string) =>
    Effect.gen(function* () {
      const tab = tabOfDocument.get(document);
      if (tab === undefined) return documentGone;
      return (yield* reach(origin, tab, document)) ?? (yield* goneFrom(origin, tab));
    });

  const attempt = (origin: string, tab: number, limit: Duration.Duration) =>
    Effect.gen(function* () {
      const scope = yield* Scope.fork(yield* Effect.scope);
      const found = Option.getOrUndefined(yield* Effect.timeoutOption(Scope.provide(reach(origin, tab, undefined), scope), limit));
      if (found !== undefined) return found;
      yield* Scope.close(scope, Exit.void);
      yield* tabs.drop(tab);
      return undefined;
    });

  const inAnyDocument = (origin: string) =>
    Effect.gen(function* () {
      const noDocument: OutcomeOnlyBeforeDocumentPortHasRequest = { kind: "noDocument" };
      const open = yield* Effect.promise(() => browser.tabs.query({}));
      yield* Effect.forEach(open.filter(isAsleep), ({ id }) => tabs.drop(id), { discard: true });
      const usable = open.filter(isUsable(origin, tabs.isClosed)).sort((one, other) => other.lastAccessed - one.lastAccessed);
      for (const { id } of usable) {
        const found = yield* attempt(origin, id, openTabLimit);
        if (found !== undefined) return found;
      }
      const own = yield* tabs.at(origin);
      return own === undefined ? noDocument : ((yield* attempt(origin, own, ownTabLimit)) ?? noDocument);
    });

  return (request, arrived) => {
    const { origin, document: named } = request;
    const deadline = Math.min(arrived + Math.min(request.timeLimit, longestLimit), request.notAfter ?? Infinity);
    let isHandedOver = false;

    const handOver = ({ port, closed, answered, tab, document }: Found) =>
      Effect.gen(function* () {
        const { origins } = yield* access.read;
        if (!origins.has(origin)) return { kind: "originDenied" } as const;
        if ((yield* Clock.currentTimeMillis) >= deadline) return { kind: "expired" } as const;
        const { method, url, headers, cookieHeaders, body, send } = request;
        const asked: Asked = { origin, method, url, headers, cookieHeaders, send, deadline, ceiling: Math.min(request.ceiling, maxBodyBytes), ...(body === undefined ? {} : { body }) };
        isHandedOver = !Deferred.isDoneUnsafe(closed) && isPosted(port, asked);
        if (!isHandedOver) return named === undefined ? documentGone : yield* goneFrom(origin, tab);
        const answer = Effect.map(Deferred.await(answered), (value) => settled(value, document));
        const outcome = yield* Effect.raceFirst(answer, Effect.as(Deferred.await(closed), failed));
        if ("document" in outcome) tabOfDocument.set(outcome.document, tab);
        return outcome;
      });

    const work = Effect.scoped(
      Effect.gen(function* () {
        const lost = Deferred.makeUnsafe<void>();
        yield* access.onLost(origin, () => void Deferred.doneUnsafe(lost, Effect.void));
        const answered = Effect.gen(function* (): Effect.fn.Return<RequestOutcome, never, Scope.Scope> {
          if (!(yield* access.read).origins.has(origin)) return { kind: "originDenied" };
          const found = named === undefined ? yield* inAnyDocument(origin) : yield* inNamedDocument(origin, named);
          return "port" in found ? yield* handOver(found) : found;
        });
        return yield* Effect.raceFirst(answered, Effect.map(Deferred.await(lost), (): RequestOutcome => (isHandedOver ? failed : { kind: "originDenied" })));
      }),
    );

    const late = Effect.gen(function* () {
      yield* Effect.sleep(deadline - (yield* Clock.currentTimeMillis));
      return { kind: isHandedOver ? "timeout" : "expired" } as const;
    });

    return Effect.flatMap(Clock.currentTimeMillis, (now): Effect.Effect<RequestOutcome> => (now >= deadline ? Effect.succeed({ kind: "expired" }) : Effect.raceFirst(running.withPermit(work), late)));
  };
};
