import { Option, Schema } from "effect";
import type { Event } from "../supervisor.ts";

export type Source = "page" | "worker";

export interface ScopeOptions {
  readonly session: string;
  readonly frame: string;
  readonly loader: string;
  readonly framed: boolean;
  readonly navigates: boolean;
}

export interface Joined {
  readonly session: string;
  readonly asks: boolean;
}

export interface Scope {
  readonly see: (event: Event) => Joined | undefined;
  readonly follow: (session: string, tab?: string) => void;
  readonly sourceOf: (event: Event, frame: string | undefined) => Source | undefined;
  readonly holds: (event: Event) => boolean;
  readonly hears: (event: Event) => boolean;
  readonly isClosed: () => boolean;
  readonly close: () => void;
  readonly document: () => string;
  readonly leaves: (session: string) => boolean;
  readonly left: () => ReadonlyArray<string>;
}

const Attached = Schema.decodeUnknownOption(Schema.Struct({ sessionId: Schema.String, waitingForDebugger: Schema.optionalKey(Schema.Boolean), targetInfo: Schema.Struct({ type: Schema.String, targetId: Schema.optionalKey(Schema.String) }) }));
const Detached = Schema.decodeUnknownOption(Schema.Struct({ sessionId: Schema.String }));
const Navigated = Schema.decodeUnknownOption(Schema.Struct({ frame: Schema.Struct({ id: Schema.String, loaderId: Schema.String }) }));

interface Elsewhere {
  readonly frame: string | undefined;
  readonly isTab: boolean;
  isEmpty: boolean;
  hasLeft: boolean;
}

const worklet = /worklet$/u;

export const makeScope = ({ session, frame, loader, framed, navigates }: ScopeOptions): Scope => {
  const [workers, others] = [new Set<string>(), new Set<string>()];
  const elsewhere = new Map<string, Elsewhere>();
  let [document, successor, hasFrames, isClosed] = [loader, navigates, framed, false];

  const close = () => {
    isClosed = true;
  };

  const holds = (event: Event) => event.sessionId === session || (event.sessionId !== undefined && workers.has(event.sessionId));

  const hears = (event: Event) => holds(event) || (event.sessionId !== undefined && others.has(event.sessionId));

  const attached = (event: Event): Joined | undefined => {
    const { sessionId, targetInfo, waitingForDebugger = false } = Option.getOrUndefined(Attached(event.params)) ?? {};
    if (sessionId === undefined || targetInfo === undefined || !hears(event)) return undefined;
    if (worklet.test(targetInfo.type)) return { session: sessionId, asks: false };
    (event.sessionId !== session || targetInfo.type !== "worker" || hasFrames || isClosed ? others : workers).add(sessionId);
    if (targetInfo.type === "iframe") elsewhere.set(sessionId, { frame: targetInfo.targetId, isTab: false, isEmpty: waitingForDebugger, hasLeft: false });
    return { session: sessionId, asks: true };
  };

  const detached = (event: Event) => {
    const gone = Option.getOrUndefined(Detached(event.params))?.sessionId;
    if (gone === session) close();
    const other = elsewhere.get(gone ?? "");
    if (other !== undefined) other.hasLeft = true;
  };

  const navigated = (event: Event) => {
    const next = Option.getOrUndefined(Navigated(event.params))?.frame;
    const other = elsewhere.get(event.sessionId ?? "");
    if (other !== undefined && next?.id === other.frame) {
      other.hasLeft ||= !other.isEmpty;
      other.isEmpty = false;
    }
    if (event.sessionId !== session || next?.id !== frame || next.loaderId === document) return;
    if (!successor) return close();
    [document, successor, hasFrames] = [next.loaderId, false, false];
    for (const worker of workers) others.add(worker);
    workers.clear();
    for (const [id, { isTab }] of elsewhere) if (!isTab) elsewhere.delete(id);
  };

  const see = (event: Event) => {
    if (event.method === "Target.attachedToTarget") return attached(event);
    if (event.skipped === true && event.method.startsWith("Page.") && event.sessionId === session) close();
    switch (event.method) {
      case "Target.detachedFromTarget":
        detached(event);
        return undefined;
      case "Page.frameNavigated":
        navigated(event);
        return undefined;
      case "Page.frameAttached":
        hasFrames ||= event.sessionId === session;
        return undefined;
      case "Inspector.targetCrashed":
      case "Inspector.detached":
        if (event.sessionId === session) close();
        return undefined;
      default:
        return undefined;
    }
  };

  return {
    see,
    follow: (other, tab) => {
      others.add(other);
      if (tab !== undefined) elsewhere.set(other, { frame: tab, isTab: true, isEmpty: false, hasLeft: false });
    },
    sourceOf: (event, of) => {
      if (event.sessionId === session) return of === frame ? "page" : undefined;
      return event.sessionId !== undefined && workers.has(event.sessionId) ? "worker" : undefined;
    },
    holds,
    hears,
    isClosed: () => isClosed,
    close,
    document: () => document,
    leaves: (other) => elsewhere.has(other),
    left: () => [...(isClosed ? [session] : []), ...[...elsewhere].flatMap(([id, { hasLeft }]) => (hasLeft ? [id] : []))],
  };
};
