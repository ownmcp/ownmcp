import { describe, expect, test } from "bun:test";
import { follow, makeWakes } from "@ownmcp.dev/mirror/changelog";
import type { Principal } from "@ownmcp.dev/contracts/grant";
import { newFenceToken } from "@ownmcp.dev/protocol/interface";
import { Deferred, Effect, Exit, Fiber, Result, Scope, Stream, SubscriptionRef } from "effect";
import { TestClock } from "effect/testing";
import { handlesAt, makeLog, openFence, runLifetime, seeded, seqs, vaultOf } from "../../../../packages/mirror/test/lifetime-support.ts";
import { scratch } from "../../../../packages/mirror/test/support.ts";
import { actingAs, freshGrant, stdio } from "../profiles.ts";
import { controlFrame, controlTags, makePairs } from "../control-link.ts";
import { type Affected, type Carrier, confirmed, confirmWithin, makeAuthority } from "./authority.ts";
import { makeDelivered } from "./delivered.ts";
import { besideLink, makeDelivery } from "./mcp-delivery.ts";
import { stdioCarrier } from "./stdio-carrier.ts";
import { uriOfFeed } from "./surface.ts";

const refs = [["a", "g1"]] as const;

const feed = { integration: "shop", account: "a" };

const uri = uriOfFeed(feed);

const otherFeed = { integration: "shop", account: "b" };

const otherUri = uriOfFeed(otherFeed);

const settled = Effect.promise(async () => {
  for (let round = 0; round < 40; round += 1) await new Promise<void>((resolve) => setImmediate(resolve));
});

const later = (steps: number) => Effect.repeat(Effect.andThen(TestClock.adjust("15 seconds"), settled), { times: steps - 1 });

type Listening = { readonly leave: Effect.Effect<void>; readonly hears: () => boolean; readonly take: (uri: string, lastByte: number) => boolean };

type Ending = { readonly isDone: () => boolean; readonly names: Effect.Effect<ReadonlyArray<Principal>> };

type Followed = { readonly listen: (subscription: string, uris?: ReadonlyArray<string>) => Effect.Effect<Listening>; readonly loseRight: Effect.Effect<void>; readonly readTo: (subscription: string, sequence: number) => void; readonly change: (affected: Affected) => Effect.Effect<Ending>; readonly handed: (lastByte: number) => void; readonly duringCheck: (work: Effect.Effect<unknown>) => void; readonly close: Effect.Effect<void>; readonly published: () => number; readonly closed: () => boolean };

const paused = (account: string): Affected => ({ _tag: "Paused", account });

const newest = 5;

const rank = { logGeneration: 1, grant: 1 };

const endsAtOnce: Effect.Effect<Carrier> = Effect.succeed({ principal: stdio("default"), lost: Deferred.makeUnsafe<void>(), taken: () => undefined, fence: (entry) => Effect.sync(entry.end), cut: Effect.void });

const following = <A>(use: (context: Followed) => Effect.Effect<A>, overStdio = true) =>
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
        const command = new TransformStream<Uint8Array, Uint8Array>();
        const writer = command.writable.getWriter();
        const pairs = makePairs();
        const token = newFenceToken();
        const paired = yield* pairs.data(token);
        yield* pairs.control(token, { readable: command.readable, write: async () => undefined, destroy: () => undefined }, Effect.never);
        const carrier = yield* overStdio ? stdioCarrier(authority, stdio("default"), paired, { forceEnd: Effect.void }) : endsAtOnce;
        let isOpen = true;
        let check: Effect.Effect<unknown> = Effect.void;
        const delivered = makeDelivered();
        const session = { id: "session", isOneClient: true };
        let published = 0;
        log.events.splice(0);
        const listens = makeDelivery({
          feeds: {
            followed: () => Effect.map(SubscriptionRef.get(rights), (held) => (held ? [feed, otherFeed] : [])),
            isBehind: (_caller, _account, reached) => Effect.suspend(() => Effect.as(check, (reached(rank) ?? 0) < newest)),
            subject: (_caller, account) => Effect.suspend(() => (isOpen ? Effect.succeed({ ...feed, account, kinds: new Set(["message"]) }) : Effect.fail({ _tag: "GrantDenied" as const }))),
          },
          delivered,
          authority,
          follow: (account) => (account === feed.account ? follow({ handles, wakes }, account) : Stream.concat(Stream.make(undefined), Stream.never)),
        })({
          caller: actingAs("default"),
          session,
          changes: SubscriptionRef.changes(rights),
          entrance: besideLink(Effect.void, carrier, authority),
          updates: true,
          publish: () => Effect.sync(() => void (published += 1)),
        });
        const listen = (subscription: string, uris: ReadonlyArray<string> = [uri]) =>
          Effect.gen(function* () {
            const scope = yield* Scope.make();
            const opened = yield* Scope.provide(listens({ subscription, uris }), scope);
            const updates = Result.getOrThrow(opened);
            yield* updates.acknowledged;
            yield* settled;
            const hears = () => {
              const leaving = updates.taken(uri);
              leaving?.end();
              return leaving !== undefined;
            };
            const take = (address: string, lastByte: number) => {
              const leaving = updates.taken(address);
              leaving?.taken(lastByte);
              return leaving !== undefined;
            };
            return { hears, take, leave: Effect.andThen(Scope.close(scope, Exit.void), settled) };
          });
        return yield* use({
          listen,
          loseRight: Effect.andThen(SubscriptionRef.set(rights, false), settled),
          readTo: (subscription, sequence) => delivered.read(session, feed, subscription, { ...rank, sequence }),
          change: (affected) =>
            Effect.gen(function* () {
              const change = yield* Effect.forkDetach(confirmed(authority.change<void, never>("every", () => [affected])(Effect.void)), { startImmediately: true });
              yield* settled;
              return { isDone: () => change.pollUnsafe() !== undefined, names: Effect.map(Fiber.join(change), ({ unconfirmed }) => unconfirmed) };
            }),
          handed: (lastByte) => void writer.write(controlFrame(controlTags.handed, lastByte)),
          duringCheck: (work) => void (check = work),
          close: Effect.sync(() => void (isOpen = false)),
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

  test("are withheld once a pause has ended the entry of the one that waits", async () => {
    const heard = await following(
      ({ listen, change }) =>
        Effect.gen(function* () {
          const { hears } = yield* listen("1");
          yield* change(paused("a"));
          return hears();
        }),
      false,
    );
    expect(heard).toBe(false);
  });

  test("hold a pause over stdio until the command has handed the waiting one over", async () => {
    const seen = await following(({ listen, change, handed }) =>
      Effect.gen(function* () {
        const { take } = yield* listen("1");
        const pause = yield* change(paused("a"));
        const early = pause.isDone();
        const leaves = take(uri, 900);
        yield* settled;
        const taken = pause.isDone();
        handed(900);
        yield* settled;
        return { early, leaves, taken, done: pause.isDone(), names: yield* pause.names };
      }),
    );
    expect(seen).toEqual({ early: false, leaves: true, taken: false, done: true, names: [] });
  });

  test("on two accounts leave each by itself, so a pause of the second waits for its own alone", async () => {
    const seen = await following(({ listen, change, handed }) =>
      Effect.gen(function* () {
        const { take } = yield* listen("1", [uri, otherUri]);
        const pause = yield* change(paused("b"));
        const early = pause.isDone();
        const second = take(otherUri, 900);
        handed(900);
        yield* settled;
        const isDone = pause.isDone();
        const first = take(uri, 1_800);
        if (!isDone) yield* TestClock.adjust(confirmWithin);
        return { early, second, isDone, names: yield* pause.names, first };
      }),
    );
    expect(seen).toEqual({ early: false, second: true, isDone: true, names: [], first: true });
  });

  test("hold no pause once their listen has ended, although one still waits", async () => {
    const seen = await following(({ listen, change, published }) =>
      Effect.gen(function* () {
        const { leave, hears } = yield* listen("1");
        const waiting = published();
        yield* leave;
        const pause = yield* change(paused("a"));
        const isDone = pause.isDone();
        if (!isDone) yield* TestClock.adjust(confirmWithin);
        return { waiting, isDone, names: yield* pause.names, heard: hears() };
      }),
    );
    expect(seen).toEqual({ waiting: 1, isDone: true, names: [], heard: false });
  });

  test("are not sent when the right ends between the check of the listen and the publication", async () => {
    const seen = await following(({ listen, change, duringCheck, close, published }) =>
      Effect.gen(function* () {
        const endings: Array<Ending> = [];
        duringCheck(Effect.andThen(close, Effect.tap(change({ _tag: "Narrowed", principal: stdio("default"), grant: freshGrant(stdio("default")) }), (ending) => Effect.sync(() => void endings.push(ending)))));
        const { hears } = yield* listen("1");
        yield* settled;
        return { saved: endings.map(({ isDone }) => isDone()), published: published(), heard: hears() };
      }),
    );
    expect(seen).toEqual({ saved: [true], published: 0, heard: false });
  });
});
