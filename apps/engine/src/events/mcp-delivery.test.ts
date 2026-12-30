import { describe, expect, test } from "bun:test";
import { follow, makeWakes } from "@ownmcp.dev/mirror/changelog";
import { Deferred, Effect, Exit, Result, Scope, SubscriptionRef } from "effect";
import { TestClock } from "effect/testing";
import { handlesAt, makeLog, openFence, runLifetime, seeded, seqs, vaultOf } from "../../../../packages/mirror/test/lifetime-support.ts";
import { scratch } from "../../../../packages/mirror/test/support.ts";
import { actingAs, stdio } from "../profiles.ts";
import { type Carrier, makeAuthority } from "./authority.ts";
import { makeDelivered } from "./delivered.ts";
import { besideLink, makeDelivery } from "./mcp-delivery.ts";
import { uriOfFeed } from "./surface.ts";

const refs = [["a", "g1"]] as const;

const feed = { integration: "shop", account: "a" };

const uri = uriOfFeed(feed);

const settled = Effect.promise(async () => {
  for (let round = 0; round < 40; round += 1) await new Promise<void>((resolve) => setImmediate(resolve));
});

const later = (steps: number) => Effect.repeat(Effect.andThen(TestClock.adjust("15 seconds"), settled), { times: steps - 1 });

type Listening = { readonly leave: Effect.Effect<void> };

type Followed = { readonly listen: (subscription: string) => Effect.Effect<Listening>; readonly loseRight: Effect.Effect<void>; readonly published: () => number; readonly closed: () => boolean };

const following = <A>(isBehind: boolean, use: (context: Followed) => Effect.Effect<A>) =>
  scratch((root) => {
    const log = makeLog();
    return runLifetime(
      log,
      vaultOf(refs),
      Effect.gen(function* () {
        yield* seeded(root, refs);
        const fence = yield* openFence(root, "fresh");
        const handles = yield* handlesAt(root, fence, refs, log);
        const wakes = yield* makeWakes;
        const rights = yield* SubscriptionRef.make(true);
        const authority = makeAuthority(() => true);
        const carrier: Carrier = { principal: stdio("default"), lost: Deferred.makeUnsafe<void>(), taken: () => undefined, fence: () => Effect.never, cut: Effect.void };
        let published = 0;
        log.events.splice(0);
        const listens = makeDelivery({
          feeds: {
            followed: () => Effect.map(SubscriptionRef.get(rights), (held) => (held ? [feed] : [])),
            isBehind: () => Effect.succeed(isBehind),
            subject: () => Effect.succeed({ ...feed, kinds: new Set(["message"]) }),
          },
          delivered: makeDelivered(),
          authority,
          follow: (account) => follow({ handles, wakes }, account),
        })({
          caller: actingAs("default"),
          session: { id: "session", isOneClient: true },
          changes: SubscriptionRef.changes(rights),
          entrance: besideLink(Effect.void, carrier, authority),
          updates: true,
          publish: () => Effect.sync(() => void (published += 1)),
        });
        const listen = (subscription: string) =>
          Effect.gen(function* () {
            const scope = yield* Scope.make();
            const opened = yield* Scope.provide(listens({ subscription, uris: [uri] }), scope);
            yield* Result.getOrThrow(opened).acknowledged;
            yield* settled;
            return { leave: Effect.andThen(Scope.close(scope, Exit.void), settled) };
          });
        return yield* use({ listen, loseRight: Effect.andThen(SubscriptionRef.set(rights, false), settled), published: () => published, closed: () => seqs(log, "open", "a").length === seqs(log, "close", "a").length });
      }).pipe(Effect.provide(TestClock.layer())),
    );
  });

describe("a listen that follows an account", () => {
  test("keeps the store of the account open while one of two is left, and the store closes 60 s after the last one", async () => {
    const seen = await following(false, ({ listen, closed }) =>
      Effect.gen(function* () {
        const first = yield* listen("1");
        const second = yield* listen("2");
        yield* later(4);
        yield* first.leave;
        yield* later(5);
        const afterFirst = closed();
        yield* second.leave;
        yield* later(3);
        const early = closed();
        yield* later(1);
        return { afterFirst, early, afterLast: closed() };
      }),
    );
    expect(seen).toEqual({ afterFirst: false, early: false, afterLast: true });
  });

  test.each([
    ["its right is taken away", ({ loseRight }: Followed) => loseRight],
    ["its connection is cut", (_: Followed, { leave }: Listening) => leave],
  ])("lets the store close after 60 s when %s while an update still waits for its command", async (_, end) => {
    const seen = await following(true, (context) =>
      Effect.gen(function* () {
        const listening = yield* context.listen("1");
        yield* later(2);
        const waiting = context.published();
        yield* end(context, listening);
        yield* later(3);
        const early = context.closed();
        yield* later(1);
        return { waiting, early, late: context.closed() };
      }),
    );
    expect(seen).toEqual({ waiting: 1, early: false, late: true });
  });
});
