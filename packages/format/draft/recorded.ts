export type HeldText = { readonly state: "complete" | "cut"; readonly text: string } | { readonly state: "absent" | "overLimit" | "unsupported" | "invalid" | "unavailable" | "incomplete" };

export interface RecordedHop {
  readonly method: string;
  readonly address: string;
  readonly status: number | null;
  readonly headers: Readonly<Record<string, string>>;
  readonly sent: HeldText;
  readonly received: HeldText;
}

export type RecordedAction = { readonly kind: "navigate"; readonly address: string } | { readonly kind: "click" | "hover" | "press" | "scroll" | "snapshot" | "type" | "wait" };

export interface RecordedCapture {
  readonly action: RecordedAction;
  readonly requests: ReadonlyArray<RecordedHop>;
}

export interface TaskRecording {
  readonly id: string;
  readonly isDone: boolean;
  readonly captures: ReadonlyArray<RecordedCapture>;
}

const marked = /\[(?:(?:value|redacted):[a-z]+(?::[a-z]+)?(?::\d+)*|typed(?::\d+)?|protected|cookie:[^\]\s]+:(?:raw|unquote))\]/gu;

export const marksIn = (text: string): ReadonlyArray<string> => text.match(marked) ?? [];

export const isMasked = (text: string) => marksIn(text).length > 0;

export const isComparable = (mark: string) => /:\d+\]$/u.test(mark) || mark.startsWith("[cookie:");

export const isTyped = (text: string) => /^\[typed(?::\d+)?\]$/u.test(text);

export type DerivedCookie = { readonly cookie: string; readonly transform: "raw" | "unquote" };

export const cookieIn = (text: string): DerivedCookie | undefined => {
  const [, cookie, transform] = /^\[cookie:(.+):(raw|unquote)\]$/u.exec(text) ?? [];
  return cookie === undefined || (transform !== "raw" && transform !== "unquote") ? undefined : { cookie, transform };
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
