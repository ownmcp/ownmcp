import { issuing } from "./names.ts";

export interface CookieSent {
  readonly name: string;
  readonly value: string;
}

export type CookieForm = "raw" | "unquote" | "decode";

export interface Told {
  readonly scheme: string;
  readonly cookie: string;
  readonly form: CookieForm;
}

const linkedFrom = 8;

const scheme = /^(?:bearer|token|basic) +/iu;

const secretWord = /(?:^|[_-])(?:pin|pwd?)(?:$|[_-])|[2m]fa|code/iu;

const isShort = (value: string) => value.length < linkedFrom && !/\d{4}/u.test(value.replace(/[\s-]/gu, ""));

const isMixed = (value: string) => value.length >= 6 && /\p{L}/u.test(value) && /\d/u.test(value);

const unquoted = (value: string) => (/^".*"$/su.test(value) ? value.slice(1, -1) : value);

const decoded = (value: string) => {
  try {
    return decodeURIComponent(unquoted(value));
  } catch {
    return value;
  }
};

export const formsOf = (value: string): ReadonlyArray<string> => [...new Set([value, unquoted(value), decoded(value)])];

const formOf = (cookie: string, value: string): CookieForm | undefined => {
  if (cookie === value) return "raw";
  if (unquoted(cookie) === value) return "unquote";
  return decoded(cookie) === value ? "decode" : undefined;
};

export const cookieIn = (value: string, sent: ReadonlyArray<CookieSent>): Told | undefined => {
  const [opening = ""] = scheme.exec(value) ?? [];
  const wanted = value.slice(opening.length);
  if (wanted.length < linkedFrom) return undefined;
  const found = new Map<string, CookieForm>();
  for (const cookie of sent) {
    const form = formOf(cookie.value, wanted);
    if (form !== undefined) found.set(cookie.name, form);
  }
  const [told] = found;
  return told === undefined || found.size > 1 ? undefined : { scheme: opening, cookie: told[0], form: told[1] };
};

export const isSimple = (name: string, value: string, cookies: ReadonlySet<string>) =>
  isShort(value) && !isMixed(value) && !issuing.test(name) && !secretWord.test(name) && !cookies.has(value);
