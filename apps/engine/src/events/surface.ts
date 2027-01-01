import { toRefusal } from "@ownmcp.dev/contracts/errors";
import { FeedHead } from "@ownmcp.dev/contracts/feed";
import type { Added, Registry } from "@ownmcp.dev/front/server";
import { Effect, Option, Result, Schema, Stream } from "effect";
import { McpSchema, McpServer } from "effect/ai";
import { type ActionCaller, type Assistant, Principal } from "../profiles.ts";
import { UpToDate } from "../control-link.ts";
import { Delivered, type Feed, ReadingSession, type Session, subscriptionIn } from "./delivered.ts";
import { Feeds } from "./feed.ts";

const encodeHead = Schema.encodeEffect(Schema.fromJsonString(FeedHead), { onExcessProperty: "error" });

class HeadRefused extends Schema.TaggedError<HeadRefused>()("HeadRefused", { message: Schema.String }) {}

const feedScheme = "ownmcp://events/";

export const uriOfFeed = ({ integration, account }: Feed) => `${feedScheme}${encodeURIComponent(integration)}/${encodeURIComponent(account)}`;

const subscriptionOf = Effect.map(Effect.serviceOption(McpSchema.McpRequestContext), (context) => Option.getOrUndefined(Option.map(context, ({ requestMetadata }) => subscriptionIn(requestMetadata))));

const headOf = (caller: ActionCaller, session: Session, feed: Feed) =>
  Effect.gen(function* () {
    const { head } = yield* Feeds;
    const delivered = yield* Delivered;
    const subscription = yield* subscriptionOf;
    const found = yield* Effect.mapError(
      head(caller, feed.account, (now) => delivered.at(session, feed, subscription, now)),
      (error) => new HeadRefused({ message: toRefusal(error).message }),
    );
    return yield* Effect.orDie(encodeHead(found));
  });

export const feedOf = (uri: string): Feed | undefined => {
  if (!uri.startsWith(feedScheme)) return undefined;
  const [integration = "", account = ""] = Result.getOrElse(
    Result.try(() => uri.slice(feedScheme.length).split("/").map(decodeURIComponent)),
    () => [],
  );
  return { integration, account };
};

export type FeedResources = Added & { readonly publish: (uri: string) => Effect.Effect<void> };

export const feedResources = (caller: Assistant, session: Session, changes: Stream.Stream<unknown>): FeedResources => {
  let published: Registry | undefined;
  const shown = Effect.flatMap(Feeds, ({ granted }) => Effect.map(granted(caller), (feeds) => new Map(feeds.map((feed) => [uriOfFeed(feed), feed]))));
  return {
    publish: (uri) => Effect.suspend(() => published?.notifications["notifications/resources/updated"]({ uri }) ?? Effect.void),
    visible: (_, target) => Effect.map(shown, (feeds) => feeds.has(target)),
    register: Effect.gen(function* () {
      const registry = yield* McpServer.McpServer;
      published = registry;
      const registered = new Set<string>();
      let listed = new Set<string>();
      const follow = Effect.gen(function* () {
        const feeds = yield* shown;
        const now = new Set(feeds.keys());
        const back = [...now].some((uri) => registered.has(uri) && !listed.has(uri));
        const gone = !listed.isSubsetOf(now);
        listed = now;
        for (const [uri, feed] of feeds) {
          if (registered.has(uri)) continue;
          registered.add(uri);
          yield* McpServer.registerResource({ uri, name: `Events of ${feed.account} on ${feed.integration}`, mimeType: "application/json", content: headOf(caller, session, feed) });
        }
        if (back || gone) yield* registry.notifications["notifications/resources/list_changed"]({});
      });
      yield* follow;
      yield* Effect.forkScoped(Stream.runForEach(changes, () => follow));
    }),
  };
};

export const readEvents = ({ account, after }: { readonly account: string; readonly after: string }) =>
  Effect.gen(function* () {
    const { read } = yield* Feeds;
    yield* Effect.flatten(UpToDate);
    const { page, integration, grant } = yield* read(yield* Principal, { account, after });
    (yield* Delivered).read(yield* ReadingSession, { integration, account }, yield* subscriptionOf, { logGeneration: page.logGeneration, grant, sequence: page.sequence });
    return page;
  });

export const readSnapshot = (request: { readonly account: string; readonly continuation?: string }) => Effect.andThen(Effect.flatten(UpToDate), Effect.flatMap(Feeds, ({ snapshot }) => Principal.use((caller) => snapshot(caller, request))));
