import { type Duration, Effect, FiberMap } from "effect";
import type { AccountId } from "./state.ts";

export interface FeedEvent {
  readonly number: number;
  readonly token: number;
  readonly entity: string;
  readonly revision: number;
  readonly body: string;
}

export type NewEvent = Partial<Omit<FeedEvent, "number">>;

export interface Place {
  readonly event: number;
  readonly bytes?: number;
}

export type Gap = "answered" | "silent";

export type LiveRoute = "events" | "socket" | "gateway";

export interface LiveConnection {
  readonly route: LiveRoute;
  readonly status: number;
  readonly account: AccountId | undefined;
  readonly resume: number | undefined;
  readonly open: boolean;
  readonly sent: readonly Uint8Array[];
  readonly received: readonly string[];
  readonly closeCode: number | undefined;
}

export interface Link {
  readonly heartbeat: Uint8Array;
  readonly write: (bytes: Uint8Array, whole: boolean) => void;
  readonly cut: () => void;
}

export interface Line {
  readonly isOpen: () => boolean;
  readonly bind: (account: AccountId, resume: number | undefined) => void;
  readonly send: (bytes: Uint8Array) => void;
  readonly offer: (event: number, bytes: Uint8Array) => void;
  readonly heard: (text: string) => void;
  readonly cut: () => void;
  readonly ended: (closeCode?: number) => void;
  readonly onEnd: (use: (closeCode: number | undefined) => void) => void;
}

export type Listener = (event: FeedEvent | undefined) => void;

export type Entry =
  | { readonly _tag: "Open"; readonly after: number | undefined; readonly missed: readonly FeedEvent[] }
  | { readonly _tag: "Gone"; readonly first: number }
  | { readonly _tag: "Redirect" }
  | { readonly _tag: "Invalid" };

type Script = {
  readonly events: FeedEvent[];
  readonly drops: Place[];
  readonly listeners: Set<Listener>;
  next: number;
  latest: number;
  gap: Gap;
  redirects: number;
};

type Kept = { -readonly [Key in keyof LiveConnection]: LiveConnection[Key] } & { readonly sent: Uint8Array[]; readonly received: string[] };

const encoder = new TextEncoder();

export const encoded = (value: unknown) => encoder.encode(JSON.stringify(value));

export const replay = <E extends { readonly number: number }>(events: readonly E[], after: number, latest: number) => {
  const left = events.slice(Math.max(0, events.length - latest));
  const missed = left.filter(({ number }) => number > after);
  return { missed, first: left[0]?.number, complete: missed.length === events.filter(({ number }) => number > after).length };
};

export const makeFeed = Effect.gen(function* () {
  const scripts = new Map<AccountId, Script>();
  const connections: Kept[] = [];
  const lines = new Map<Kept, { readonly line: Line; readonly link: Link }>();
  const watchers = new Set<() => void>();
  const beats = yield* FiberMap.make<AccountId>();

  const scriptOf = (account: AccountId) => {
    const found = scripts.get(account);
    if (found !== undefined) return found;
    const script: Script = { events: [], drops: [], listeners: new Set(), next: 1, latest: Number.POSITIVE_INFINITY, gap: "answered", redirects: 0 };
    scripts.set(account, script);
    return script;
  };

  const changed = () => {
    for (const watcher of [...watchers]) watcher();
  };

  const note = (route: LiveRoute, status: number, account?: AccountId, resume?: number) => {
    const kept: Kept = { route, status, account, resume, open: false, sent: [], received: [], closeCode: undefined };
    connections.push(kept);
    changed();
    return kept;
  };

  const listen = (account: AccountId, listener: Listener) => {
    const { listeners } = scriptOf(account);
    listeners.add(listener);
    return () => void listeners.delete(listener);
  };

  const enter = (account: AccountId, resume: string | undefined): Entry => {
    if (resume !== undefined && !(/^\d+$/u.test(resume) && Number.isSafeInteger(Number(resume)))) return { _tag: "Invalid" };
    const script = scriptOf(account);
    if (script.redirects > 0) {
      script.redirects -= 1;
      return { _tag: "Redirect" };
    }
    if (resume === undefined) return { _tag: "Open", after: undefined, missed: [] };
    const after = Number(resume);
    const { missed, first, complete } = replay(script.events, after, script.latest);
    return complete || script.gap === "silent" ? { _tag: "Open", after, missed } : { _tag: "Gone", first: first ?? script.next };
  };

  const open = (route: LiveRoute, status: number, link: Link): Line => {
    const kept = note(route, status);
    const endings: Array<(closeCode: number | undefined) => void> = [];
    let place: Place | undefined;
    kept.open = true;

    const put = (bytes: Uint8Array, whole: boolean) => {
      if (!kept.open) return;
      kept.sent.push(bytes);
      link.write(bytes, whole);
      changed();
    };

    const line: Line = {
      isOpen: () => kept.open,
      bind: (account, resume) => {
        if (kept.account === undefined) place = scriptOf(account).drops.shift();
        kept.account = account;
        kept.resume = resume;
        changed();
      },
      send: (bytes) => put(bytes, true),
      offer: (event, bytes) => {
        if (place?.event !== event) return put(bytes, true);
        const end = place.bytes ?? bytes.length;
        if (end > 0) put(bytes.subarray(0, end), end >= bytes.length);
        line.cut();
      },
      heard: (text) => {
        kept.received.push(text);
        changed();
      },
      cut: () => {
        if (!kept.open) return;
        line.ended();
        link.cut();
      },
      ended: (closeCode) => {
        if (!kept.open) return;
        kept.open = false;
        kept.closeCode = closeCode;
        lines.delete(kept);
        for (const ending of endings) ending(closeCode);
        changed();
      },
      onEnd: (use) => void endings.push(use),
    };
    lines.set(kept, { line, link });
    changed();
    return line;
  };

  const follow = (line: Line, account: AccountId, entry: Extract<Entry, { readonly _tag: "Open" }>, encode: (event: FeedEvent) => Uint8Array) => {
    line.bind(account, entry.after);
    line.onEnd(listen(account, (event) => {
      if (event !== undefined && event.number > (entry.after ?? 0)) line.offer(event.number, encode(event));
    }));
    for (const event of entry.missed) line.offer(event.number, encode(event));
  };

  const linesOf = (account: AccountId) => [...lines].flatMap(([kept, held]) => (kept.account === account ? [{ ...held, route: kept.route }] : []));

  const heartbeat = (account: AccountId) =>
    Effect.sync(() => {
      for (const { line, link } of linesOf(account)) line.send(link.heartbeat);
    });

  const seen = (): readonly LiveConnection[] => connections.map((kept) => ({ ...kept, sent: [...kept.sent], received: [...kept.received] }));

  return {
    note,
    listen,
    enter,
    open,
    follow,
    replayOf: (account: AccountId) => ({ latest: scriptOf(account).latest, gap: scriptOf(account).gap }),
    directions: {
      append: (account: AccountId, event: NewEvent = {}) =>
        Effect.sync((): FeedEvent => {
          const script = scriptOf(account);
          const number = script.next;
          const appended: FeedEvent = { number, token: number, entity: `m-${number}`, revision: 1, body: `Event ${number}`, ...event };
          script.next += 1;
          script.events.push(appended);
          for (const listener of [...script.listeners]) listener(appended);
          return appended;
        }),
      skipNumber: (account: AccountId) =>
        Effect.sync(() => {
          const script = scriptOf(account);
          script.next += 1;
          for (const listener of [...script.listeners]) listener(undefined);
        }),
      keepLatest: (account: AccountId, latest: number, gap: Gap) =>
        Effect.sync(() => {
          const script = scriptOf(account);
          script.latest = latest;
          script.gap = gap;
        }),
      drop: (account: AccountId, places: readonly Place[]) => Effect.sync(() => void scriptOf(account).drops.push(...places)),
      redirectNext: (account: AccountId) =>
        Effect.sync(() => {
          scriptOf(account).redirects += 1;
        }),
      sendRaw: (account: AccountId, bytes: Uint8Array) =>
        Effect.sync(() => {
          for (const { line, route } of linesOf(account)) if (route === "events") line.send(bytes);
        }),
      heartbeat,
      heartbeatEvery: (account: AccountId, interval: Duration.Input | undefined) =>
        interval === undefined ? FiberMap.remove(beats, account) : Effect.asVoid(FiberMap.run(beats, account, Effect.forever(Effect.andThen(Effect.sleep(interval), heartbeat(account))))),
      connections: Effect.sync(seen),
      until: (reached: (connections: readonly LiveConnection[]) => boolean) =>
        Effect.callback<readonly LiveConnection[]>((resume) => {
          const check = () => {
            const now = seen();
            if (!reached(now)) return;
            watchers.delete(check);
            queueMicrotask(() => resume(Effect.succeed(now)));
          };
          watchers.add(check);
          check();
          return Effect.sync(() => void watchers.delete(check));
        }),
    },
  };
});

export type Feed = Effect.Success<typeof makeFeed>;
