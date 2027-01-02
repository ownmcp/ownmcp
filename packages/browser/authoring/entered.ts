import type { Credential } from "@ownmcp.dev/core/redact";
import { Option, Schema } from "effect";
import type { Event } from "../supervisor.ts";
import { cardSpellings, isCard } from "./cards.ts";
import { codesIn } from "./names.ts";
import { beginning, type Typed, typedText } from "./typed.ts";

const world = "ownmcp-entered";

const binding = "entered";

const heldFrom = 4;

const wordFrom = 8;

const mark = "[redacted:known]";

const Told = Schema.decodeUnknownOption(Schema.Struct({ name: Schema.Literal(binding), payload: Schema.String, executionContextId: Schema.Number }));

interface PageField {
  readonly tagName: string;
  readonly type: string;
  readonly value: string;
  readonly name: string;
  readonly id: string;
  readonly placeholder: string;
  readonly autocomplete: string;
  readonly maxLength: number;
  readonly form: PageFields | null;
  readonly parentElement: { readonly parentElement: PageFields | null } | null;
  readonly labels: Iterable<{ readonly textContent: string | null }> | null;
  readonly getAttribute: (name: string) => string | null;
}

interface PageElement {
  readonly shadowRoot: PageFields | null;
}

interface PageFields {
  readonly querySelectorAll: { (selector: "input"): Iterable<PageField>; (selector: "*"): Iterable<PageElement> };
}

interface PageEvent {
  readonly type: string;
  readonly isTrusted: boolean;
  readonly composedPath: () => ReadonlyArray<object>;
}

declare const document: PageFields & { readonly readyState: string };
declare const addEventListener: (kind: string, heard: (event: PageEvent) => void, options: true | { readonly once: true }) => void;
declare const removeEventListener: typeof addEventListener;

const hearsInPage = (told: string, isCard: (text: string) => boolean) => {
  const held: { enteredBefore?: () => void; [name: string]: unknown } = globalThis;
  held.enteredBefore?.();
  const secret = /(?:^|\s)(?:one-time-code|current-password|new-password|cc-number|cc-csc)(?:\s|$)/;
  const named = /one.?time|otp|einmal|passcode|password|passwort|kennwort|^\s*code\s*$|(?:^|[^a-z])pin(?:[^a-z]|$)|(?:verif\w*|security|confirm\w*|best\S*|login|sms|2fa|mfa).?code/i;
  const longest = 4096;
  const fields = new WeakSet<PageField>();
  const numbers = new WeakMap<PageField, number>();
  let last = 0;
  const waiting: Array<string> = [];
  let later: ReturnType<typeof setTimeout> | undefined;
  const tells = () => {
    const tell = held[told];
    if (typeof tell === "function") for (const value of waiting.splice(0)) tell(value);
    else later ??= setTimeout(() => {
      later = undefined;
      tells();
    }, 20);
  };
  const isField = (node: object | undefined): node is PageField => node !== undefined && "tagName" in node && node.tagName === "INPUT";
  const isSecret = (field: PageField) => {
    if (field.type === "password" || secret.test(field.autocomplete) || [field.name, field.id, field.placeholder, field.getAttribute("aria-label") ?? "", ...[...(field.labels ?? [])].map(({ textContent }) => textContent ?? "")].some((text) => named.test(text))) fields.add(field);
    return fields.has(field);
  };
  const numberOf = (field: PageField) => {
    const number = numbers.get(field) ?? (last += 1);
    numbers.set(field, number);
    return number;
  };
  const looks = (field: PageField, isLeft: boolean) => {
    if (field.value === "") return;
    const row = field.maxLength === 1 ? [...(field.form ?? field.parentElement?.parentElement ?? document).querySelectorAll("input")].filter(({ maxLength }) => maxLength === 1) : [field];
    const value = row.map((one) => one.value.slice(0, longest + 1)).join("");
    if (row.length < 4 && !row.some(isSecret) && !isCard(value)) return;
    waiting.push(value.length > longest ? "" : `${numberOf(row[0] ?? field)}${isLeft && row.length === 1 ? "!" : " "}${value}`);
    tells();
  };
  const isOpen = (node: object | undefined) => node === undefined || ("tagName" in node && /^(?:INPUT|TEXTAREA|SELECT)$/.test(String(node.tagName))) || ("isContentEditable" in node && node.isContentEditable === true);
  const heard = (event: PageEvent) => {
    const [field] = event.composedPath();
    if (isField(field)) return looks(field, event.type === "change");
    if (!event.isTrusted || isOpen(field)) return;
    waiting.push("");
    tells();
  };
  const kinds = ["input", "change"] as const;
  for (const kind of kinds) addEventListener(kind, heard, true);
  held.enteredBefore = () => {
    for (const kind of kinds) removeEventListener(kind, heard, true);
    clearTimeout(later);
  };
  const looksIn = (fields: PageFields) => {
    for (const field of fields.querySelectorAll("input")) looks(field, true);
    for (const { shadowRoot } of fields.querySelectorAll("*")) if (shadowRoot !== null) looksIn(shadowRoot);
  };
  const begins = () => looksIn(document);
  if (document.readyState === "loading") addEventListener("DOMContentLoaded", begins, { once: true });
  else begins();
};

export const hearing = { method: "Page.addScriptToEvaluateOnNewDocument", params: { source: `(${hearsInPage.toString()})(${JSON.stringify(binding)}, ${isCard.toString()})`, worldName: world, runImmediately: true } } as const;

export const answering = { method: "Runtime.addBinding", params: { name: binding, executionContextName: world } } as const;

const writtenAs = (text: string) => [...new Set([text, ...(isCard(text) ? cardSpellings(text) : /^\d(?:[ -]?\d)+$/u.test(text) ? [text.replace(/\D/gu, "")] : [])])];

export interface Entered {
  readonly see: (event: Event) => void;
  readonly misses: () => (hasLeft: boolean) => void;
  readonly isWhole: () => boolean;
  readonly isLost: () => boolean;
  readonly credentials: () => ReadonlyArray<Credential>;
  readonly hides: (typed: Typed) => Typed;
}

interface Entry {
  readonly field: string;
  readonly value: string;
  readonly isLeft: boolean;
}

const entryIn = ({ params, sessionId = "" }: Event, payload: string): Entry | undefined => {
  const [, number, kind, value] = /^(\d+)([ !])(.+)$/su.exec(payload) ?? [];
  return number === undefined || value === undefined ? undefined : { field: [sessionId, Option.getOrUndefined(Told(params))?.executionContextId, number].join("/"), value, isLeft: kind === "!" };
};

export const makeEntered = (): Entered => {
  const entries: Array<Entry> = [];
  const values = () => [...new Set(entries.map(({ value }) => value))];
  const doubts = new Set<object>();
  let isLost = false;
  return {
    misses: () => {
      const one = {};
      doubts.add(one);
      return (hasLeft) => {
        doubts.delete(one);
        isLost ||= !hasLeft;
      };
    },
    isWhole: () => !isLost && doubts.size === 0,
    isLost: () => isLost,
    see: (event) => {
      const payload = event.method === "Runtime.bindingCalled" ? Option.getOrUndefined(Told(event.params))?.payload : undefined;
      if (payload === undefined) return;
      const entry = entryIn(event, payload);
      if (entry === undefined) isLost = true;
      else {
        const at = entries.findLastIndex(({ field }) => field === entry.field);
        const before = entries[at];
        if (!entry.isLeft && before?.value.startsWith(entry.value) === true) return;
        if (before !== undefined && !before.isLeft && entry.value.startsWith(before.value)) entries.splice(at, 1);
        if (!entries.some(({ field, value }) => field === entry.field && value === entry.value)) entries.push(entry);
      }
    },
    credentials: () => values().filter((text) => text.trim().length >= heldFrom).flatMap(writtenAs).flatMap((text) => [...codesIn(text), { value: text, identified: true, ...(text.length < wordFrom || codesIn(text).length > 0 ? { isCode: true as const } : {}) }]),
    hides: (typed) => {
      const long = values().flatMap(writtenAs).filter((text) => text.trim().length >= beginning);
      if (long.length === 0) return typed;
      const beginnings = typedText(long.map((text) => [text]), 1, { mark, rows: long });
      return {
        inText: (text) => {
          const copy = typed.inText(text);
          return copy === undefined ? undefined : beginnings.inText(copy);
        },
        inJson: (node) => beginnings.inJson(typed.inJson(node)),
      };
    },
  };
};

