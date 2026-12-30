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

type Listening = { readonly leave: Effect.Effect<void>; readonly hears: () => boolean };

type Followed = { readonly listen: (subscription: string) => Effect.Effect<Listening>; readonly loseRight: Effect.Effect<void>; readonly readTo: (subscription: string, sequence: number) => void; readonly pause: Effect.Effect<unknown>; readonly published: () => number; readonly closed: () => boolean };

const newest = 5;

const rank = { logGeneration: 1, grant: 1 };

const following = <A>(use: (context: Followed) => Effect.Effect<A>) =>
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
        const carrier: Carrier = { principal: stdio("default"), lost: Deferred.makeUnsafe<void>(), taken: () => undefined, fence: (entry) => Effect.sync(entry.end), cut: Effect.void };
        const delivered = makeDelivered();
        const session = { id: "session", isOneClient: true };
        let published = 0;
        log.events.splice(0);
        const listens = makeDelivery({
          feeds: {
            followed: () => Effect.map(SubscriptionRef.get(rights), (held) => (held ? [feed] : [])),
            isBehind: (_caller, _account, reached) => Effect.succeed((reached(rank) ?? 0) < newest),
            subject: () => Effect.succeed({ ...feed, kinds: new Set(["message"]) }),
          },
          delivered,
          authority,
          follow: (account) => follow({ handles, wakes }, account),
        })({
          caller: actingAs("default"),
          session,
          changes: SubscriptionRef.changes(rights),
          entrance: besideLink(Effect.void, carrier, authority),
          updates: true,
          publish: () => Effect.sync(() => void (published += 1)),
        });
        const listen = (subscription: string) =>
          Effect.gen(function* () {
            const scope = yield* Scope.make();
            const opened = yield* Scope.provide(listens({ subscription, uris: [uri] }), scope);
            const updates = Result.getOrThrow(opened);
            yield* updates.acknowledged;
            yield* settled;
            const hears = () => {
              const leaving = updates.taken(uri);
              leaving?.end();
              return leaving !== undefined;
            };
            return { hears, leave: Effect.andThen(Scope.close(scope, Exit.void), settled) };
          });
        return yield* use({
          listen,
          loseRight: Effect.andThen(SubscriptionRef.set(rights, false), settled),
          readTo: (subscription, sequence) => delivered.read(session, feed, subscription, { ...rank, sequence }),
          pause: authority.change<void, never>(["a"], () => [{ _tag: "Paused", account: "a" }])(Effect.void),
          published: () => published,
          closed: () => seqs(log, "open", "a").length === seqs(log, "close", "a").length,
        });
      }).pipe(Effect.provide(TestClock.layer())),
    );
  });

describe("a listen that follows an account", () => {
  test("keeps the store of the account open while one of two is left, and the store closes 60 s after the last one", async () => {
    const seen = await following(({ listen, closed, readTo }) =>
      Effect.gen(function* () {
        const first = yield* listen("1");
        const second = yield* listen("2");
        for (const subscription of ["1", "2"]) readTo(subscription, newest);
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
    const seen = await following((context) =>
      Effect.gen(function* () {
        const listening = yield* context.listen("1");
        yield* later(2);
        const waiting = context.published() > 0;
        yield* end(context, listening);
        yield* later(3);
        const early = context.closed();
        yield* later(1);
        return { waiting, early, late: context.closed() };
      }),
    );
    expect(seen).toEqual({ waiting: true, early: false, late: true });
  });
});

describe("the updates of a listen", () => {
  test("come again every 30 s until a read that names the listen has reached the newest change, and a second listen keeps its own", async () => {
    const seen = await following(({ listen, readTo }) =>
      Effect.gen(function* () {
        const listens = [yield* listen("1"), yield* listen("2")];
        const heard = () => listens.map(({ hears }) => hears());
        const [first, atOnce] = [heard(), heard()];
        yield* later(2);
        const again = heard();
        readTo("1", newest - 1);
        yield* later(2);
        const partly = heard();
        readTo("1", newest);
        yield* later(2);
        return { first, atOnce, again, partly, caughtUp: heard() };
      }),
    );
    expect(seen).toEqual({ first: [true, true], atOnce: [false, false], again: [true, true], partly: [true, true], caughtUp: [false, true] });
  });

  test("are published once more after 30 s when one was lost on its way, and count as one", async () => {
    const seen = await following(({ listen, published }) =>
      Effect.gen(function* () {
        const { hears } = yield* listen("1");
        const first = published();
        yield* later(2);
        return { first, later: published(), heard: [hears(), hears()] };
      }),
    );
    expect(seen).toEqual({ first: 1, later: 2, heard: [true, false] });
  });

  test("are withheld when the account is paused while one waits", async () => {
    const heard = await following(({ listen, pause }) =>
      Effect.gen(function* () {
        const { hears } = yield* listen("1");
        yield* pause;
        yield* settled;
        return hears();
      }),
    );
    expect(heard).toBe(false);
  });
});
