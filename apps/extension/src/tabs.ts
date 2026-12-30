import { Clock, Deferred, Duration, Effect, type Fiber, Option, type Scope } from "effect";
import { originOf } from "./access.ts";
import type { Browser, Tab } from "./browser.ts";

export const idleLimit = Duration.minutes(5);

export const barredFor = Duration.minutes(5);

export const loadLimit = Duration.seconds(30);

type OwnTab = {
  readonly origin: string;
  readonly loaded: Deferred.Deferred<boolean>;
  id: number | undefined;
  users: number;
  activated: boolean;
  idle: Fiber.Fiber<void> | undefined;
};

export type OwnTabs = {
  readonly at: (origin: string) => Effect.Effect<number | undefined, never, Scope.Scope>;
  readonly use: (tab: number) => Effect.Effect<void, never, Scope.Scope>;
  readonly drop: (tab: number) => Effect.Effect<void>;
  readonly isClosed: (tab: number) => boolean;
  readonly closeAll: Effect.Effect<void>;
};

export const openOwnTabs = (browser: Browser, run: (effect: Effect.Effect<void>) => Fiber.Fiber<void>): OwnTabs => {
  const open = new Map<string, OwnTab>();
  const leaving = new Set<OwnTab>();
  const barredUntil = new Map<string, number>();
  const closed = new Set<number>();

  const all = () => [...open.values(), ...leaving];

  const byId = (id: number) => all().find((tab) => tab.id === id);

  const stopTimer = (tab: OwnTab) => {
    tab.idle?.interruptUnsafe();
    tab.idle = undefined;
  };

  const retire = (tab: OwnTab) => {
    if (open.get(tab.origin) === tab) open.delete(tab.origin);
    stopTimer(tab);
    Deferred.doneUnsafe(tab.loaded, Effect.succeed(false));
  };

  const forget = (tab: OwnTab) => {
    leaving.delete(tab);
    retire(tab);
  };

  const remove = (id: number) =>
    Effect.suspend(() => {
      closed.add(id);
      return Effect.ignore(Effect.tryPromise(() => browser.tabs.remove(id)));
    });

  const close = (tab: OwnTab) =>
    Effect.suspend(() => {
      forget(tab);
      return tab.id === undefined || tab.activated ? Effect.void : remove(tab.id);
    });

  const drop = (tab: OwnTab) =>
    Effect.suspend(() => {
      if (tab.users === 0 || tab.id === undefined || tab.activated) return close(tab);
      leaving.add(tab);
      closed.add(tab.id);
      retire(tab);
      return Effect.void;
    });

  const rest = (tab: OwnTab) => {
    if (tab.users > 0) return;
    if (leaving.has(tab)) return void run(close(tab));
    if (open.get(tab.origin) !== tab) return;
    tab.idle = run(
      Effect.andThen(
        Effect.sleep(idleLimit),
        Effect.suspend(() => {
          tab.idle = undefined;
          return close(tab);
        }),
      ),
    );
  };

  const used = (tab: OwnTab) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        tab.users += 1;
        stopTimer(tab);
      }),
      () =>
        Effect.sync(() => {
          tab.users -= 1;
          rest(tab);
        }),
    );

  const settle = (id: number, now: Tab) =>
    Effect.gen(function* () {
      const tab = byId(id);
      if (tab === undefined || now.status !== "complete" || now.pendingUrl !== undefined) return;
      if (originOf(now.url) === tab.origin) {
        Deferred.doneUnsafe(tab.loaded, Effect.succeed(true));
        if (tab.activated) forget(tab);
        return;
      }
      barredUntil.set(tab.origin, (yield* Clock.currentTimeMillis) + Duration.toMillis(barredFor));
      yield* close(tab);
    });

  const create = (tab: OwnTab) =>
    Effect.gen(function* () {
      const { id } = yield* Effect.tryPromise(() => browser.tabs.create({ url: `${tab.origin}/`, active: false }));
      if (id === undefined) return forget(tab);
      if (open.get(tab.origin) !== tab) return yield* remove(id);
      tab.id = id;
      const now = yield* Effect.tryPromise(() => browser.tabs.get(id));
      if (now.active) tab.activated = true;
      yield* settle(id, now);
      if (Option.isNone(yield* Effect.timeoutOption(Deferred.await(tab.loaded), loadLimit))) yield* drop(tab);
    }).pipe(Effect.catch(() => Effect.sync(() => forget(tab))));

  browser.tabs.onUpdated.addListener((id, _change, now) => void run(settle(id, now)));
  browser.tabs.onActivated.addListener(({ tabId }) => {
    const tab = byId(tabId);
    if (tab === undefined) return;
    tab.activated = true;
    closed.delete(tabId);
    stopTimer(tab);
    if (Deferred.isDoneUnsafe(tab.loaded)) forget(tab);
  });
  browser.tabs.onRemoved.addListener((id) => {
    closed.delete(id);
    const tab = byId(id);
    if (tab !== undefined) forget(tab);
  });
  browser.tabs.onReplaced.addListener((added, removed) => {
    const tab = byId(removed);
    if (tab !== undefined) tab.id = added;
    if (closed.delete(removed)) closed.add(added);
  });

  return {
    at: (origin) =>
      Effect.gen(function* () {
        if ((barredUntil.get(origin) ?? 0) > (yield* Clock.currentTimeMillis)) return undefined;
        barredUntil.delete(origin);
        const known = open.get(origin);
        const tab: OwnTab = known ?? { origin, loaded: Deferred.makeUnsafe(), id: undefined, users: 0, activated: false, idle: undefined };
        open.set(origin, tab);
        yield* used(tab);
        if (known === undefined) run(create(tab));
        return (yield* Deferred.await(tab.loaded)) ? tab.id : undefined;
      }),
    use: (id) =>
      Effect.suspend(() => {
        const tab = byId(id);
        return tab === undefined ? Effect.void : used(tab);
      }),
    drop: (id) =>
      Effect.suspend(() => {
        const tab = byId(id);
        return tab === undefined || leaving.has(tab) ? Effect.void : drop(tab);
      }),
    isClosed: (id) => closed.has(id),
    closeAll: Effect.suspend(() => Effect.forEach(all(), close, { concurrency: "unbounded", discard: true })),
  };
};
