import { Clock, Deferred, Duration, Effect, type Fiber, Option, type Scope } from "effect";
import { type Access, originOf } from "./access.ts";
import type { Browser, Tab } from "./browser.ts";
import type { Memory } from "./memory.ts";

export const idleLimit = Duration.minutes(5);

export const barredFor = Duration.minutes(5);

export const loadLimit = Duration.seconds(30);

export const betweenTries = Duration.seconds(1);

const recallLimit = Duration.seconds(2);

type OwnTab = {
  readonly origin: string | undefined;
  readonly loaded: Deferred.Deferred<boolean>;
  id: number | undefined;
  mark: number | undefined;
  users: number;
  activated: boolean;
  idle: Fiber.Fiber<void> | undefined;
};

const ownTab = (known: Pick<OwnTab, "origin" | "id" | "mark">): OwnTab => ({ ...known, loaded: Deferred.makeUnsafe(), users: 0, activated: false, idle: undefined });

export type OwnTabs = {
  readonly at: (origin: string) => Effect.Effect<number | undefined, never, Scope.Scope>;
  readonly use: (tab: number) => Effect.Effect<void, never, Scope.Scope>;
  readonly drop: (tab: number) => void;
  readonly isClosed: (tab: number) => boolean;
  readonly closeAll: Effect.Effect<void>;
  readonly recall: Effect.Effect<void>;
};

type Around = { readonly browser: Browser; readonly access: Access; readonly memory: Memory; readonly run: (effect: Effect.Effect<void>) => Fiber.Fiber<void> };

export const openOwnTabs = ({ browser, access, memory, run }: Around): OwnTabs => {
  const open = new Map<string, OwnTab>();
  const leaving = new Set<OwnTab>();
  const barredUntil = new Map<string, number>();
  const closed = new Set<number>();

  const all = () => [...open.values(), ...leaving];

  const byId = (id: number) => all().find((tab) => tab.id === id);

  const isOpen = (tab: OwnTab) => tab.origin !== undefined && open.get(tab.origin) === tab;

  const remember = () => void memory.write(all().flatMap(({ mark, activated }) => (mark === undefined || activated ? [] : [mark]))).catch(() => undefined);

  const stopTimer = (tab: OwnTab) => {
    tab.idle?.interruptUnsafe();
    tab.idle = undefined;
  };

  const retire = (tab: OwnTab) => {
    if (tab.origin !== undefined && isOpen(tab)) open.delete(tab.origin);
    stopTimer(tab);
    Deferred.doneUnsafe(tab.loaded, Effect.succeed(false));
  };

  const forget = (tab: OwnTab) => {
    leaving.delete(tab);
    retire(tab);
    remember();
  };

  const release = (tab: OwnTab) => {
    if (tab.id !== undefined) closed.delete(tab.id);
    forget(tab);
  };

  const leave = (tab: OwnTab) => {
    leaving.add(tab);
    if (tab.id !== undefined) closed.add(tab.id);
    retire(tab);
  };

  const untouched = (marks: ReadonlyArray<number>) =>
    Effect.map(
      Effect.tryPromise(() => browser.tabs.query({})),
      (now) => now.filter((tab): tab is Tab & { readonly id: number } => tab.id !== undefined && !tab.active && marks.includes(tab.lastAccessed)),
    );

  const isDone = (tab: OwnTab) =>
    Effect.gen(function* () {
      const [found] = tab.mark === undefined ? [] : yield* untouched([tab.mark]);
      if (tab.users > 0) return true;
      if (found === undefined || tab.activated) {
        release(tab);
        return true;
      }
      yield* Effect.tryPromise(() => browser.tabs.remove(found.id));
      return true;
    }).pipe(Effect.catch(() => Effect.succeed(false)));

  const close = (tab: OwnTab) =>
    Effect.gen(function* () {
      leave(tab);
      while (!(yield* isDone(tab))) yield* Effect.sleep(betweenTries);
    });

  const drop = (tab: OwnTab) => {
    leave(tab);
    if (tab.users === 0) run(close(tab));
  };

  const rest = (tab: OwnTab) => {
    if (tab.users > 0) return;
    if (leaving.has(tab)) return void run(close(tab));
    if (!isOpen(tab)) return;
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
      if (tab?.origin === undefined || leaving.has(tab) || now.status !== "complete" || now.pendingUrl !== undefined) return;
      if (originOf(now.url) === tab.origin) {
        Deferred.doneUnsafe(tab.loaded, Effect.succeed(true));
        if (tab.activated) forget(tab);
        return;
      }
      if ((yield* access.read).origins.has(tab.origin)) barredUntil.set(tab.origin, (yield* Clock.currentTimeMillis) + Duration.toMillis(barredFor));
      yield* close(tab);
    });

  const create = (tab: OwnTab) =>
    Effect.gen(function* () {
      const { id, lastAccessed } = yield* Effect.tryPromise(() => browser.tabs.create({ url: `${tab.origin}/`, active: false }));
      if (id === undefined) return forget(tab);
      tab.id = id;
      tab.mark = lastAccessed;
      remember();
      if (!isOpen(tab)) return yield* close(tab);
      const now = yield* Effect.tryPromise(() => browser.tabs.get(id));
      if (now.active) tab.activated = true;
      yield* settle(id, now);
      if (Option.isNone(yield* Effect.timeoutOption(Deferred.await(tab.loaded), loadLimit))) drop(tab);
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
        const tab = known ?? ownTab({ origin, id: undefined, mark: undefined });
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
    drop: (id) => {
      const tab = byId(id);
      if (tab !== undefined && !leaving.has(tab)) drop(tab);
    },
    isClosed: (id) => closed.has(id),
    closeAll: Effect.suspend(() =>
      Effect.forEach(
        all(),
        (tab) => {
          leave(tab);
          return isDone(tab);
        },
        { concurrency: "unbounded", discard: true },
      ),
    ),
    recall: Effect.gen(function* () {
      const marks = yield* Effect.tryPromise(() => memory.read());
      if (marks.length === 0) return;
      for (const { id, lastAccessed } of yield* untouched(marks)) {
        const tab = ownTab({ origin: undefined, id, mark: lastAccessed });
        drop(tab);
      }
      remember();
    }).pipe(Effect.timeoutOption(recallLimit), Effect.ignore),
  };
};
