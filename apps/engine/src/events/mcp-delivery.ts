import { type CatalogError, toRefusal } from "@ownmcp.dev/contracts/errors";
import type { Leaving, ListenRefusal, Listens } from "@ownmcp.dev/front/leaving";
import { Effect, FiberMap, Option, Schedule, type Scope, Stream } from "effect";
import type { ActionCaller } from "../profiles.ts";
import { type Carrier, CurrentCarrier, type Entry, type EventAuthority, leavingOf, type Subject } from "./authority.ts";
import type { Delivered, Feed, Session } from "./delivered.ts";
import type { Feeds } from "./feed.ts";
import { feedOf, uriOfFeed } from "./surface.ts";

export const feedHeadInterval = "30 seconds";

const followAgain = Schedule.spaced("15 seconds");

type Register = (subject: Subject) => Leaving;

export type Entrance = (feeds: ReadonlyArray<Feed>) => Effect.Effect<Register, CatalogError, Scope.Scope>;

export type DeliveryOptions = {
  readonly feeds: Pick<Feeds, "followed" | "isBehind" | "subject">;
  readonly delivered: Pick<Delivered, "opened" | "at">;
  readonly authority: Pick<EventAuthority, "permitted">;
  readonly follow: (account: string) => Stream.Stream<unknown, unknown>;
};

export type Listener = {
  readonly caller: ActionCaller;
  readonly session: Session;
  readonly changes: Stream.Stream<unknown>;
  readonly entrance: Entrance;
  readonly updates: boolean;
  readonly publish: (uri: string) => Effect.Effect<void>;
};

const refusalFor = (error: CatalogError): ListenRefusal => ({ ...toRefusal(error), status: error._tag === "GrantDenied" ? 403 : 400 });

export const besideLink =
  (current: Effect.Effect<void, CatalogError>, carrier: Carrier, { register }: Pick<EventAuthority, "register">): Entrance =>
  (feeds) =>
    Effect.as(feeds.length === 0 ? Effect.void : current, (subject) => leavingOf(register(carrier, subject)));

export const underOneAnswer =
  (caller: ActionCaller, { subject }: Pick<Feeds, "subject">, { register, permitted }: Pick<EventAuthority, "register" | "permitted">): Entrance =>
  (feeds) =>
    Effect.gen(function* () {
      const carrier = yield* CurrentCarrier;
      const entries = new Map<string, Entry>();
      const entered = (feed: Feed) =>
        Effect.gen(function* () {
          let known: Subject | undefined;
          const entry = register(carrier ?? (yield* Effect.die(new Error("A listen has no answer that carries it."))), { ...feed, kinds: new Set(), opens: (grant) => known?.opens?.(grant) ?? false });
          yield* Effect.addFinalizer(() => Effect.sync(entry.end));
          known = yield* subject(caller, feed.account);
          entries.set(uriOfFeed(feed), entry);
        }).pipe(permitted([feed.account]));
      yield* Effect.forEach(feeds, entered, { discard: true });
      return (feed) => ({ lives: () => entries.get(uriOfFeed(feed))?.lives() === true, taken: () => undefined, end: () => undefined });
    });

export const makeDelivery =
  ({ feeds, delivered, authority, follow }: DeliveryOptions) =>
  ({ caller, session, changes, entrance, updates, publish }: Listener): Listens =>
  ({ subscription, uris }) =>
    Effect.gen(function* () {
      const asked = new Map(uris.flatMap((uri) => Option.toArray(Option.map(Option.fromUndefinedOr(feedOf(uri)), (feed) => [uri, feed] as const))));
      const register = yield* entrance([...asked.values()]);
      const waiting: Array<{ readonly uri: string; readonly leaving: Leaving }> = [];
      const following = yield* FiberMap.make<string>();
      const scope = yield* Effect.scope;

      const updated = (uri: string, { account }: Feed, subject: Subject) =>
        Effect.gen(function* () {
          const update = { uri, leaving: register(subject) };
          const isOpen = yield* Effect.match(feeds.subject(caller, account), { onFailure: () => false, onSuccess: ({ kinds }) => subject.kinds.isSubsetOf(kinds) });
          if (!isOpen || !update.leaving.lives()) return update.leaving.end();
          waiting.push(update);
          yield* publish(uri);
        }).pipe(authority.permitted([account]));

      const told = (uri: string, feed: Feed, isRepeat: boolean) =>
        Effect.gen(function* () {
          if (waiting.some((update) => update.uri === uri && update.leaving.lives())) return yield* isRepeat ? publish(uri) : Effect.void;
          const subject = yield* feeds.subject(caller, feed.account);
          if (yield* feeds.isBehind(caller, feed.account, (now) => delivered.at(session, feed, subscription, now))) yield* updated(uri, feed, subject);
        }).pipe(Effect.ignore);

      const followed = (uri: string, feed: Feed) =>
        Effect.gen(function* () {
          yield* Effect.acquireRelease(Effect.sync(() => delivered.opened({ session, subscription, feed })), (close) => Effect.sync(close));
          const news = Stream.map(follow(feed.account), () => false);
          const repeats = Stream.map(Stream.fromSchedule(Schedule.spaced(feedHeadInterval)), () => true);
          yield* Stream.merge(news, repeats).pipe(
            Stream.runForEach((isRepeat) => told(uri, feed, isRepeat)),
            Effect.ignore,
            Effect.repeat(followAgain),
          );
        }).pipe(Effect.scoped);

      const adjusted = Effect.gen(function* () {
        const open = new Set((yield* feeds.followed(caller)).map(uriOfFeed));
        for (const [uri, feed] of asked) {
          if (open.has(uriOfFeed(feed))) yield* FiberMap.run(following, uri, followed(uri, feed), { onlyIfMissing: true });
          else yield* FiberMap.remove(following, uri);
        }
      });

      yield* Effect.addFinalizer(() => Effect.sync(() => waiting.splice(0).forEach(({ leaving }) => leaving.end())));

      return {
        acknowledged: !updates ? Effect.void : Effect.asVoid(Effect.forkIn(Effect.andThen(adjusted, Stream.runForEach(changes, () => adjusted)), scope)),
        owns: (uri: string) => asked.has(uri),
        taken: (uri: string) => {
          const at = waiting.findIndex((update) => update.uri === uri);
          const [update] = at === -1 ? [] : waiting.splice(at, 1);
          return update?.leaving.lives() === true ? update.leaving : undefined;
        },
      };
    }).pipe(Effect.mapError(refusalFor), Effect.result);
