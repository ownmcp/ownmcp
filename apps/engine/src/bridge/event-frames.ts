import type { BridgeEvent, Change } from "@ownmcp.dev/bridge-sdk/connect";
import { Result } from "effect";
import { workerFrame } from "./wire.ts";

type SyncGap = Extract<BridgeEvent, { readonly _tag: "SyncGap" }>;

const frameOf = (event: BridgeEvent) => Result.try(() => workerFrame({ _tag: "Event", event }));

const threadOf = (change: Change) => {
  if (change._tag === "MessageCreated") return change.message.thread;
  if (change._tag === "ThreadUpdated") return change.info.thread;
  return "thread" in change ? change.thread : undefined;
};

export const eventFrames = (event: BridgeEvent): ReadonlyArray<Uint8Array> => {
  const whole = frameOf(event);
  if (Result.isSuccess(whole) || event._tag !== "Batch") return [Result.getOrThrow(whole)];
  const { source, changes } = event;
  const lost = new Set(changes.filter((change) => Result.isFailure(frameOf({ _tag: "Batch", source, changes: [change] }))));
  const gaps = [...lost].map((change) => {
    const gap: SyncGap = { _tag: "SyncGap", source, changeKinds: [change._tag] };
    const thread = threadOf(change);
    return Result.getOrElse(frameOf(thread === undefined ? gap : { ...gap, thread }), () => Result.getOrThrow(frameOf(gap)));
  });
  return [...gaps, Result.getOrThrow(frameOf({ ...event, changes: changes.filter((change) => !lost.has(change)) }))];
};
