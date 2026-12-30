import type { ToolResultError } from "@ownmcp.dev/contracts/errors";
import { Clock, Context, Deferred, Duration, Effect, type Scope } from "effect";
import type { Duplex, Sleep } from "./session.ts";
import { type System, system } from "./system.ts";

export const pairingWindow = Duration.seconds(25);

export const drainWindow = 1_000;

export const feedUpdatesOnStdio: { readonly [S in System]: boolean } = { darwin: false, linux: false, win32: false };

export const FeedUpdatesOnStdio = Context.Reference<boolean>("ownmcp/engine/FeedUpdatesOnStdio", { defaultValue: () => feedUpdatesOnStdio[system] });

export const controlTags = { marker: 0x01, handed: 0x02, stop: 0x03, paired: 0x04, passed: 0x06 } as const;

const frameLength = 9;

export const controlFrame = (tag: number, byte = 0) => {
  const bytes = new Uint8Array(frameLength);
  const view = new DataView(bytes.buffer);
  view.setUint8(0, tag);
  view.setBigUint64(1, BigInt(byte));
  return bytes;
};

export async function* controlFrames(readable: ReadableStream<Uint8Array>) {
  let held: Uint8Array = new Uint8Array(0);
  for await (const chunk of readable) {
    held = Buffer.concat([held, chunk]);
    for (; held.length >= frameLength; held = held.subarray(frameLength)) {
      const view = new DataView(held.buffer, held.byteOffset, frameLength);
      yield { tag: view.getUint8(0), byte: Number(view.getBigUint64(1)) };
    }
  }
}

export type ControlLink = {
  readonly mark: (byte: number) => void;
  readonly reached: (byte: number, then: () => void) => void;
  readonly stop: Effect.Effect<void>;
  readonly close: Effect.Effect<void>;
  readonly ended: Effect.Effect<void>;
  readonly isOpen: () => boolean;
};

export const openControl = (duplex: Duplex): ControlLink => {
  const ended = Deferred.makeUnsafe<void>();
  const waiting = new Set<{ readonly byte: number; readonly then: () => void }>();
  let handed = 0;
  let closed = false;
  const send = (tag: number, byte?: number) => void duplex.write(controlFrame(tag, byte)).catch(() => undefined);
  const reach = (byte: number) => {
    handed = Math.max(handed, byte);
    for (const waiter of waiting) {
      if (waiter.byte > handed) continue;
      waiting.delete(waiter);
      waiter.then();
    }
  };
  const follow = async () => {
    for await (const { tag, byte } of controlFrames(duplex.readable)) if (tag === controlTags.handed || tag === controlTags.passed) reach(byte);
  };
  void follow()
    .catch(() => undefined)
    .then(() => {
      if (closed) return;
      reach(Infinity);
      Deferred.doneUnsafe(ended, Effect.void);
      duplex.destroy();
    });
  return {
    mark: (byte) => {
      if (handed < byte) send(controlTags.marker, byte);
    },
    reached: (byte, then) => {
      if (handed >= byte) then();
      else waiting.add({ byte, then });
    },
    stop: Effect.sync(() => send(controlTags.stop)),
    close: Effect.sync(() => {
      closed = true;
      duplex.destroy();
    }),
    ended: Deferred.await(ended),
    isOpen: () => !Deferred.isDoneUnsafe(ended),
  };
};

export type Paired = {
  readonly current: () => ControlLink | undefined;
  readonly link: Effect.Effect<ControlLink | undefined>;
};

const unpaired: Paired = { current: () => undefined, link: Effect.undefined };

type Pair = { readonly data: Deferred.Deferred<void>; readonly control: Deferred.Deferred<void>; claimed: boolean; link: ControlLink | undefined; forgottenAt: bigint | undefined };

export type Pairs = {
  readonly data: (token: string | undefined) => Effect.Effect<Paired, never, Scope.Scope>;
  readonly control: (token: string, duplex: Duplex, stopping: Effect.Effect<void>) => Effect.Effect<void>;
  readonly close: Effect.Effect<void>;
};

const windowEnd = Effect.map(Clock.monotonicTimeNanos, (now) => now + Duration.toNanosUnsafe(pairingWindow));

export const makePairs = (): Pairs => {
  const pairs = new Map<string, Pair>();
  const pairOf = (token: string) =>
    Effect.map(Clock.monotonicTimeNanos, (now) => {
      for (const [known, { forgottenAt, link }] of pairs) if (forgottenAt !== undefined && forgottenAt <= now && link?.isOpen() !== true) pairs.delete(known);
      const pair = pairs.get(token) ?? { data: Deferred.makeUnsafe<void>(), control: Deferred.makeUnsafe<void>(), claimed: false, link: undefined, forgottenAt: undefined };
      pairs.set(token, pair);
      return pair;
    });

  const data: Pairs["data"] = (token) =>
    Effect.gen(function* () {
      if (token === undefined) return unpaired;
      const until = yield* windowEnd;
      const pair = yield* pairOf(token);
      if (!Deferred.doneUnsafe(pair.data, Effect.void)) return unpaired;
      yield* Effect.addFinalizer(() =>
        Effect.map(windowEnd, (end) => {
          pair.forgottenAt = end;
        }),
      );
      const current = () => (pair.link?.isOpen() === true ? pair.link : undefined);
      const waited = Effect.flatMap(Clock.monotonicTimeNanos, (now) => (now >= until ? Effect.void : Effect.raceFirst(Deferred.await(pair.control), Effect.sleep(Duration.nanos(until - now)))));
      return { current, link: Effect.andThen(waited, Effect.sync(current)) };
    });

  const control: Pairs["control"] = (token, duplex, stopping) =>
    Effect.suspend(() => {
      let paired = false;
      return Effect.gen(function* () {
        const pair = yield* pairOf(token);
        if (pair.claimed || pair.forgottenAt !== undefined) return;
        pair.claimed = true;
        const given = Effect.as(Effect.raceFirst(Effect.sleep(pairingWindow), stopping), false);
        if (!(yield* Effect.raceFirst(Effect.as(Deferred.await(pair.data), true), given))) return void pairs.delete(token);
        paired = true;
        pair.link = openControl(duplex);
        void duplex.write(controlFrame(controlTags.paired)).catch(() => undefined);
        Deferred.doneUnsafe(pair.control, Effect.void);
      }).pipe(Effect.ensuring(Effect.sync(() => (paired ? undefined : duplex.destroy()))));
    });

  const close = Effect.suspend(() => Effect.forEach([...pairs.values()], ({ link }) => link?.close ?? Effect.void, { discard: true }));

  return { data, control, close };
};

const assistantOutdated: ToolResultError = { _tag: "AssistantOutdated" };

export const UpToDate = Context.Reference<Effect.Effect<void, ToolResultError>>("ownmcp/engine/UpToDate", { defaultValue: () => Effect.void });

export const upToDate = ({ link }: Paired): Effect.Effect<void, ToolResultError> => Effect.flatMap(link, (found) => (found === undefined ? Effect.fail(assistantOutdated) : Effect.void));

export type Handoff = (bytes: Uint8Array, stopped: AbortSignal) => Promise<void>;

export type Stopped = "lost" | "unread";

export const fencedOutput = (write: Handoff, sleep: Sleep) => {
  const stop = new AbortController();
  const stopped = Promise.withResolvers<Stopped>();
  const marks = new Map<number, AbortController>();
  let link: Duplex | undefined;
  let handed = 0;
  let told = 0;
  let telling = false;
  const end = (reason: Stopped) => {
    stop.abort(new Error("The output is fenced."));
    stopped.resolve(reason);
  };
  const send = async (tag: number, byte: number) => {
    await link?.write(controlFrame(tag, byte)).catch(() => undefined);
  };
  const tell = async () => {
    if (telling || link === undefined) return;
    telling = true;
    while (told < handed) {
      const now = handed;
      await send(controlTags.handed, now);
      told = now;
    }
    telling = false;
  };
  const mark = (byte: number) => {
    if (handed >= byte) return void send(controlTags.passed, byte);
    if (marks.has(byte)) return;
    const reached = new AbortController();
    marks.set(byte, reached);
    sleep(drainWindow, reached.signal).then(
      () => end("unread"),
      () => undefined,
    );
  };
  const hand = async (bytes: Uint8Array) => {
    stop.signal.throwIfAborted();
    await write(bytes, stop.signal);
    handed += bytes.length;
    for (const [byte, reached] of marks) {
      if (byte > handed) continue;
      marks.delete(byte);
      reached.abort();
      void send(controlTags.passed, byte);
    }
    void tell();
  };
  const follow = async (duplex: Duplex) => {
    let paired = false;
    link = duplex;
    void tell();
    try {
      for await (const { tag, byte } of controlFrames(duplex.readable)) {
        paired = true;
        if (tag === controlTags.marker) mark(byte);
        if (tag === controlTags.stop) end("unread");
      }
    } catch {
      if (paired) return end("lost");
    }
    if (paired) return end("lost");
    link = undefined;
  };
  return { hand, follow, stopped: stopped.promise };
};
