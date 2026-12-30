import { Option, Schema } from "effect";
import type { Event } from "../supervisor.ts";

export type Source = "page" | "worker";

export type Closed = "left" | "lost";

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
  readonly follow: (session: string) => void;
  readonly sourceOf: (event: Event, frame: string | undefined) => Source | undefined;
  readonly holds: (event: Event) => boolean;
  readonly hears: (event: Event) => boolean;
  readonly closed: () => Closed | undefined;
  readonly lose: () => void;
}

const Attached = Schema.decodeUnknownOption(Schema.Struct({ sessionId: Schema.String, targetInfo: Schema.Struct({ type: Schema.String }) }));
const Detached = Schema.decodeUnknownOption(Schema.Struct({ sessionId: Schema.String }));
const Navigated = Schema.decodeUnknownOption(Schema.Struct({ frame: Schema.Struct({ id: Schema.String, loaderId: Schema.String }) }));

const worklet = /worklet$/u;

export const makeScope = ({ session, frame, loader, framed, navigates }: ScopeOptions): Scope => {
  const [workers, others] = [new Set<string>(), new Set<string>()];
  let [document, successor, hasFrames, closed]: [string, boolean, boolean, Closed | undefined] = [loader, navigates, framed, undefined];

  const close = (reason: Closed) => {
    closed ??= reason;
  };

  const holds = (event: Event) => event.sessionId === session || (event.sessionId !== undefined && workers.has(event.sessionId));

  const hears = (event: Event) => holds(event) || (event.sessionId !== undefined && others.has(event.sessionId));

  const attached = (event: Event): Joined | undefined => {
    const { sessionId, targetInfo } = Option.getOrUndefined(Attached(event.params)) ?? {};
    if (sessionId === undefined || targetInfo === undefined || !hears(event)) return undefined;
    if (worklet.test(targetInfo.type)) return { session: sessionId, asks: false };
    (event.sessionId !== session || targetInfo.type !== "worker" || hasFrames || closed !== undefined ? others : workers).add(sessionId);
    return { session: sessionId, asks: true };
  };

  const detached = (event: Event) => {
    if (Option.getOrUndefined(Detached(event.params))?.sessionId === session) close("lost");
  };

  const navigated = (event: Event) => {
    const next = Option.getOrUndefined(Navigated(event.params))?.frame;
    if (event.sessionId !== session || next?.id !== frame || next.loaderId === document) return;
    if (!successor) return close("left");
    [document, successor, hasFrames] = [next.loaderId, false, false];
  };

  const see = (event: Event) => {
    if (event.method === "Target.attachedToTarget") return attached(event);
    if (closed !== undefined) return undefined;
    if (event.skipped === true && event.method.startsWith("Page.") && event.sessionId === session) close("lost");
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
        if (event.sessionId === session) close("lost");
        return undefined;
      default:
        return undefined;
    }
  };

  return {
    see,
    follow: (other) => void others.add(other),
    sourceOf: (event, of) => {
      if (event.sessionId === session) return of === frame ? "page" : undefined;
      return event.sessionId !== undefined && workers.has(event.sessionId) ? "worker" : undefined;
    },
    holds,
    hears,
    closed: () => closed,
    lose: () => close("lost"),
  };
};
