import type { BatchSource, BridgeEvent, Change } from "@ownmcp.dev/bridge-sdk/connect";
import { Result } from "effect";
import { workerFrame } from "./wire.ts";

type SyncGap = Extract<BridgeEvent, { readonly _tag: "SyncGap" }>;

const frameOf = (event: BridgeEvent) => Result.try(() => workerFrame({ _tag: "Event", event }));

const threadOf = (change: Change) => {
  if (change._tag === "MessageCreated") return change.message.thread;
  if (change._tag === "ThreadUpdated") return change.info.thread;
  return "thread" in change ? change.thread : undefined;
};

const gapOf = (source: BatchSource, change: Change): SyncGap => {
  const gap: SyncGap = { _tag: "SyncGap", source, changeKinds: [change._tag] };
  const thread = threadOf(change);
  const inThread = thread === undefined ? gap : { ...gap, thread };
  return Result.isSuccess(frameOf(inThread)) ? inThread : gap;
};

export const unwritable = (source: BatchSource, changes: ReadonlyArray<Change>): ReadonlyMap<Change, SyncGap> =>
  new Map(changes.filter((change) => Result.isFailure(frameOf({ _tag: "Batch", source, changes: [change] }))).map((change) => [change, gapOf(source, change)]));

export const eventFrames = (event: BridgeEvent): ReadonlyArray<Uint8Array> => {
  const whole = frameOf(event);
  if (Result.isSuccess(whole) || event._tag !== "Batch") return [Result.getOrThrow(whole)];
  const lost = unwritable(event.source, event.changes);
  return [...lost.values(), { ...event, changes: event.changes.filter((change) => !lost.has(change)) }].map((each) => Result.getOrThrow(frameOf(each)));
};
