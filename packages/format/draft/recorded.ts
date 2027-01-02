export type HeldText = { readonly state: "complete" | "cut"; readonly text: string } | { readonly state: "absent" | "overLimit" | "unsupported" | "invalid" | "unavailable" | "incomplete" | "outline" };

export type HopKind = "Document" | "Fetch" | "XHR" | "EventSource";

export interface RecordedHop {
  readonly kind?: HopKind;
  readonly method: string;
  readonly address: string;
  readonly status: number | null;
  readonly at?: number;
  readonly until?: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly sent: HeldText;
  readonly received: HeldText;
}

export interface RecordedSocket {
  readonly kind: "WebSocket";
  readonly address: string | null;
  readonly status: number | null;
  readonly at?: number;
  readonly until?: number;
}

export interface RecordedMessage {
  readonly at: number;
  readonly sent?: HeldText;
  readonly received?: HeldText;
}

export type RecordedAction = { readonly kind: "navigate"; readonly address: string } | { readonly kind: "click" | "hover" | "press" | "scroll" | "snapshot" | "type" | "wait" };

export interface RecordedCapture {
  readonly action: RecordedAction;
  readonly at?: number;
  readonly requests: ReadonlyArray<RecordedHop | RecordedSocket>;
  readonly messages?: ReadonlyArray<RecordedMessage>;
}

export const hopsOf = ({ requests }: RecordedCapture): ReadonlyArray<RecordedHop> => requests.filter((request) => request.kind !== "WebSocket");

export type StateKind = "offline" | "asleep" | "loading" | "waiting" | "person" | "rateLimited" | "gone";

export interface RecordedState {
  readonly kind: StateKind;
  readonly at: number;
  readonly until?: number;
  readonly reason?: string;
}

export interface PageLook {
  readonly icon?: string;
  readonly themeColor?: string;
}

export interface TaskRecording {
  readonly id: string;
  readonly end: "done" | "failed" | "interrupted";
  readonly look?: PageLook;
  readonly captures: ReadonlyArray<RecordedCapture>;
  readonly states?: ReadonlyArray<RecordedState>;
}

const marked = /\[(?:(?:value|redacted):[a-z]+(?::[a-z]+)?(?::\d+)*|typed(?::\d+)?|protected|cookie:[^\]\s]+:(?:raw|unquote|decode))\]/gu;

export const marksIn = (text: string): ReadonlyArray<string> => text.match(marked) ?? [];

export const isMasked = (text: string) => marksIn(text).length > 0;

export const withoutMarks = (text: string): ReadonlyArray<string> => text.split(marked).map((part) => part.trim()).filter((part) => part !== "");

export const isComparable = (mark: string) => /:\d+\]$/u.test(mark) || mark.startsWith("[cookie:");

export const headerMark = "[redacted:header]";

export const missesText = ({ state }: HeldText) => state !== "complete" && state !== "absent";

export interface Around {
  readonly before: string;
  readonly after: string;
}

const only = (text: string) => {
  const marks = marksIn(text);
  const [mark = ""] = marks;
  return marks.length === 1 ? { mark, before: text.slice(0, text.indexOf(mark)), after: text.slice(text.indexOf(mark) + mark.length) } : undefined;
};

export const typedIn = (text: string): Around | undefined => {
  const found = only(text);
  return found === undefined || !/^\[typed(?::\d+)?\]$/u.test(found.mark) ? undefined : { before: found.before, after: found.after };
};

export type DerivedCookie = { readonly cookie: string; readonly transform: "raw" | "unquote" | "decode" } & Around;

export const cookieIn = (text: string): DerivedCookie | undefined => {
  const found = only(text);
  const [, cookie, transform] = /^\[cookie:(.+):(raw|unquote|decode)\]$/u.exec(found?.mark ?? "") ?? [];
  return found === undefined || cookie === undefined || (transform !== "raw" && transform !== "unquote" && transform !== "decode") ? undefined : { cookie, transform, before: found.before, after: found.after };
};

export interface StandIns {
  readonly written: (text: string) => string;
  readonly cookies: () => Readonly<Record<string, string>>;
}

export const standIns = (): StandIns => {
  const given = new Map<string, string>();
  const cookies = new Map<string, string>();
  const standIn = (mark: string) => {
    const derived = cookieIn(mark);
    const key = derived === undefined ? mark : `cookie ${derived.cookie}`;
    const value = given.get(key) ?? `standin${given.size + 1}`;
    given.set(key, value);
    if (derived !== undefined) cookies.set(derived.cookie, derived.transform === "unquote" ? `"${value}"` : value);
    return value;
  };
  return { written: (text) => text.replaceAll(marked, standIn), cookies: () => Object.fromEntries(cookies) };
};
