import type { Hop } from "./hops.ts";

export const automaticOperation: boolean = false;

export const actionWindow = 3400;

export type Evidence = "batch" | "body-unavailable" | "listener" | "navigation-traffic" | "unlinked";

export interface Listener {
  readonly type: string;
  readonly script: string;
  readonly line: number;
  readonly column: number;
  readonly end?: { readonly line: number; readonly column: number };
}

export interface ActionSeen {
  readonly startedAt: number;
  readonly loader: string;
  readonly frame: string;
  readonly listeners: ReadonlyArray<Listener>;
  readonly navigation?: { readonly loader: string; readonly address: string };
}

export interface Attribution {
  readonly evidence: ReadonlyMap<number, Evidence>;
  readonly proposed: number | undefined;
}

const activations = new Set(
  "click dblclick auxclick contextmenu mousedown mouseup pointerdown pointerup keydown keyup keypress input beforeinput change submit wheel scroll touchstart touchend".split(" "),
);

const isIn = (listener: Listener, { script, line, column }: Hop["stack"][number]) => {
  if (script !== listener.script) return false;
  const { end } = listener;
  if (end === undefined) return line === listener.line && column >= listener.column;
  return (line > listener.line || (line === listener.line && column >= listener.column)) && (line < end.line || (line === end.line && column <= end.column));
};

const compared = (address: string) => {
  try {
    const { protocol, host, pathname, search } = new URL(address);
    return `${protocol}//${host}${pathname}${search}`;
  } catch {
    return undefined;
  }
};

export const attribute = (hops: ReadonlyArray<Hop>, batches: ReadonlyMap<number, number>, action: ActionSeen, automatic: boolean = automaticOperation): Attribution => {
  const { startedAt, loader, frame, listeners, navigation } = action;
  const active = listeners.filter(({ type }) => activations.has(type));
  const inWindow = ({ at }: Hop) => at >= startedAt && at <= startedAt + actionWindow;
  const onNavigation = (hop: Hop) => navigation !== undefined && hop.source === "page" && hop.frame === frame && hop.loader === navigation.loader;
  const expected = navigation === undefined ? undefined : compared(navigation.address);
  const starts = hops.filter((hop) => inWindow(hop) && onNavigation(hop) && hop.type === "Document" && !hop.redirect);
  const [start] = starts;
  const isStart = starts.length === 1 && start !== undefined && start.method === "GET" && start.sent.state === "absent" && start.failure === undefined && start.status !== null && expected !== undefined && compared(start.address) === expected;

  const evidenceOf = (hop: Hop): Evidence => {
    if (batches.has(hop.reference)) return "batch";
    if (hop.sent.state === "unavailable" || hop.sent.state === "overLimit") return "body-unavailable";
    if (!inWindow(hop)) return "unlinked";
    if (hop.loader === loader && hop.frame === frame && hop.stack.some((place) => active.some((listener) => isIn(listener, place)))) return "listener";
    return isStart && onNavigation(hop) ? "navigation-traffic" : "unlinked";
  };

  return { evidence: new Map(hops.map((hop) => [hop.reference, evidenceOf(hop)])), proposed: automatic && isStart ? start.reference : undefined };
};
