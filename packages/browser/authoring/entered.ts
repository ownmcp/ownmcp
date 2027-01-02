import { type Credential, type Marker, undivided } from "@ownmcp.dev/core/redact";
import { Option, Schema } from "effect";
import type { Event } from "../supervisor.ts";
import { cardSpellings, isCard } from "./cards.ts";
import { codesIn } from "./names.ts";
import { beginning, type Typed, typedText } from "./typed.ts";

const world = "ownmcp-entered";

const binding = "entered";

const heldFrom = 4;

const wordFrom = 8;

const controls = ["checkbox", "radio", "submit", "button", "reset", "image", "range", "color", "file", "hidden"] as const;

const [rowFrom, runEnd] = [4, 8];

const Told = Schema.decodeUnknownOption(Schema.Struct({ name: Schema.Literal(binding), payload: Schema.String, executionContextId: Schema.Number }));

interface PageElement {
  readonly tagName: string;
  readonly shadowRoot: PageFields | null;
}

interface PageField extends PageElement {
  readonly type: string;
  readonly value: string;
  readonly maxLength: number;
  readonly name: string;
  readonly id: string;
  readonly placeholder: string;
  readonly autocomplete: string;
  readonly labels: Iterable<{ readonly textContent: string | null }> | null;
  readonly getAttribute: (name: string) => string | null;
}

interface PageFields {
  readonly querySelectorAll: (selector: "*") => Iterable<PageElement>;
}

interface PageEvent {
  readonly type: string;
  readonly isTrusted: boolean;
  readonly composedPath: () => ReadonlyArray<object>;
}

interface Seen {
  readonly secrets: WeakSet<PageField>;
  readonly numbers: WeakMap<object, number>;
  last: number;
}

declare const document: PageFields & { readonly readyState: string };
declare const addEventListener: (kind: string, heard: (event: PageEvent) => void, options: true | { readonly once: true }) => void;
declare const removeEventListener: typeof addEventListener;

const hearsInPage = (told: string, isCard: (text: string) => boolean, controls: ReadonlyArray<string>, rowFrom: number) => {
  const held: { enteredBefore?: () => void; enteredSeen?: Seen; [name: string]: unknown } = globalThis;
  if (Object.hasOwn(held, "enteredBefore")) held.enteredBefore?.();
  const isFirst = !Object.hasOwn(held, "enteredSeen");
  const seen: Seen = (isFirst ? undefined : held.enteredSeen) ?? { secrets: new WeakSet(), numbers: new WeakMap(), last: 0 };
  Object.defineProperty(held, "enteredSeen", { value: seen, configurable: true });
  const secret = /(?:^|\s)(?:one-time-code|current-password|new-password|cc-number|cc-csc)(?:\s|$)/;
  const named = /one.?time|otp|einmal|passcode|password|passwort|kennwort|^\s*code\s*$|(?:^|[^a-z])pin(?:[^a-z]|$)|(?:verif\w{0,16}|security|confirm\w{0,16}|best\S{0,24}|login|sms|2fa|mfa|auth(?:entication|orization|orisation)?).?code|cv[cv]|(?:^|[^a-z])csc|csc(?:[^a-z]|$)|card(?!.{0,32}(?:post|zip|country|area|currency|type|error|status)).{0,32}code/i;
  const counted = /quantit|quantidad|cantidad|qty|amount|menge|anzahl|aantal|stück|stueck|(?:^|[^a-z])(?:count|stk|pcs)(?:[^a-z]|$)/i;
  const longest = 4096;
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
  const isField = (node: object | undefined): node is PageField => node !== undefined && "tagName" in node && node.tagName === "INPUT" && !("type" in node && controls.includes(String(node.type)));
  const namesOf = (field: PageField) => [field.name, field.id, field.placeholder, field.getAttribute("aria-label") ?? "", ...[...(field.labels ?? [])].map(({ textContent }) => textContent ?? "")];
  const isSecret = (field: PageField) => {
    if (field.type === "password" || secret.test(field.autocomplete) || namesOf(field).some((text) => named.test(text))) seen.secrets.add(field);
    return seen.secrets.has(field);
  };
  const isCounted = (field: PageField) => namesOf(field).some((text) => counted.test(text.replace(/([a-z])([A-Z])/g, "$1 $2")));
  const numberOf = (node: object) => {
    const number = seen.numbers.get(node) ?? (seen.last += 1);
    seen.numbers.set(node, number);
    return number;
  };
  const fieldsIn = (all: PageFields): ReadonlyArray<PageField> => [...all.querySelectorAll("*")].flatMap((node) => (isField(node) ? [node] : node.shadowRoot === null ? [] : fieldsIn(node.shadowRoot)));
  const rowsIn = (fields: ReadonlyArray<PageField>) => {
    const rows: Array<Array<PageField>> = [];
    for (const field of fields) {
      const row = rows.at(-1);
      if (field.value.length === 1 && row?.[0]?.value.length === 1) row.push(field);
      else rows.push([field]);
    }
    return rows;
  };
  const rowOf = (field: PageField) => (field.value.length === 1 ? rowsIn(fieldsIn(document)).find((row) => row.includes(field)) : undefined) ?? [field];
  const areDigits = ({ value }: PageField) => /^\d+$/.test(value);
  const isFull = ({ value, maxLength }: PageField) => value.length === maxLength && /^[\p{L}\p{N}]+$/u.test(value);
  const valueOf = (group: ReadonlyArray<PageField>) => group.map(({ value }) => value).join("");
  const cardsIn = (fields: ReadonlyArray<PageField>) =>
    fields.flatMap((_, from) => [2, 3, 4, 5, 6].map((count) => fields.slice(from, from + count)).filter((group, at) => group.length === at + 2 && group.every(areDigits) && isCard(valueOf(group))));
  const codesIn = (fields: ReadonlyArray<PageField>) => {
    const rows: Array<Array<Array<PageField>>> = [[]];
    for (const field of fields) {
      const row = rows.at(-1);
      const run = row?.at(-1);
      if (field.maxLength < 3 || field.maxLength > 10) rows.push([]);
      else if (run?.[0]?.maxLength === field.maxLength) run.push(field);
      else row?.push([field]);
    }
    return rows.flatMap((row) => row.filter((run) => (row.length === 1 || run.some(isSecret)) && run.length > 1 && run.length < 5 && run.every(isFull) && valueOf(run).length <= 10 && !run.every(isCounted)));
  };
  const joins = (fields: ReadonlyArray<PageField>, node?: PageField) => {
    for (const group of [...cardsIn(fields), ...codesIn(fields)]) {
      const [first] = group;
      if (first !== undefined && (node === undefined || group.includes(node))) waiting.push(`${numberOf(first)}.${group.length} ${valueOf(group)}`);
    }
    tells();
  };
  const looks = (row: ReadonlyArray<PageField>, isLeft: boolean) => {
    const [first] = row;
    if (first === undefined || first.value === "") return;
    const value = row.map((one) => one.value.slice(0, longest + 1)).join("");
    const isRow = row.length >= rowFrom;
    if (!row.some(isSecret) && (isRow ? row.every(isCounted) : !isCard(value))) return;
    waiting.push(value.length > longest ? "" : `${numberOf(first)}${isRow ? "#" : isLeft && row.length === 1 ? "!" : " "}${value}`);
    tells();
  };
  const looksAtAll = (isLeft: boolean) => {
    const fields = fieldsIn(document);
    for (const row of rowsIn(fields)) looks(row, isLeft);
    joins(fields);
  };
  const mayHost = (node: object) => "tagName" in node && /-|^(?:ARTICLE|ASIDE|BLOCKQUOTE|DIV|FOOTER|H[1-6]|HEADER|MAIN|NAV|P|SECTION|SPAN)$/.test(String(node.tagName));
  const isOpen = (node: object | undefined) => node === undefined || ("tagName" in node && /^(?:INPUT|TEXTAREA|SELECT)$/.test(String(node.tagName))) || ("isContentEditable" in node && node.isContentEditable === true);
  const isFocused = (node: object) => "getRootNode" in node && typeof node.getRootNode === "function" && Reflect.get(Object(node.getRootNode()), "activeElement") === node;
  const heard = (event: PageEvent) => {
    const [node] = event.composedPath();
    if (event.type === "paste") setTimeout(() => looksAtAll(false));
    else if (isField(node)) {
      looks(rowOf(node), event.type === "change");
      if (areDigits(node) || isFull(node)) joins(fieldsIn(document), node);
      setTimeout(() => {
        const row = rowOf(node);
        if (row.length >= rowFrom) looks(row, false);
      });
      return;
    }
    if (node === undefined || !event.isTrusted || isOpen(node) || !("inputType" in event || (event.type === "paste" && mayHost(node) && isFocused(node)))) return;
    waiting.push("");
    tells();
  };
  const kinds = ["input", "change", "paste"] as const;
  for (const kind of kinds) addEventListener(kind, heard, true);
  const before = () => {
    for (const kind of kinds) removeEventListener(kind, heard, true);
    clearTimeout(later);
  };
  Object.defineProperty(held, "enteredBefore", { value: before, configurable: true });
  const begins = () => looksAtAll(isFirst);
  if (document.readyState === "loading") addEventListener("DOMContentLoaded", begins, { once: true });
  else begins();
};

export const hearing = { method: "Page.addScriptToEvaluateOnNewDocument", params: { source: `(${hearsInPage.toString()})(${[binding, controls, rowFrom].map((given) => JSON.stringify(given)).toSpliced(1, 0, isCard.toString()).join()})`, worldName: world, runImmediately: true } } as const;

export const answering = { method: "Runtime.addBinding", params: { name: binding, executionContextName: world } } as const;

const writtenAs = (text: string) => [...new Set([text, text.trim(), ...(isCard(text) ? cardSpellings(text) : /^\d(?:[ -]?\d)+$/u.test(text) ? [text.replace(/\D/gu, "")] : []), undivided(text) ?? text])];

export interface Entered {
  readonly see: (event: Event) => void;
  readonly misses: () => (hasLeft: boolean) => void;
  readonly isWhole: () => boolean;
  readonly isLost: () => boolean;
  readonly credentials: () => ReadonlyArray<Credential>;
  readonly hides: (typed: Typed, marker: Marker) => Typed;
}

interface Entry {
  readonly field: string;
  readonly value: string;
  readonly isLeft: boolean;
  readonly isRow: boolean;
}

const runsIn = (row: string) => [row, ...Array.from(row, (_, at) => Array.from({ length: runEnd - rowFrom + 1 }, (_, more) => row.slice(at, at + rowFrom + more))).flat().filter(({ length }) => length >= rowFrom)];

const entryIn = ({ params, sessionId = "" }: Event, payload: string): Entry | undefined => {
  const [, number, kind, value] = /^([\d.]+)([ !#])(.+)$/su.exec(payload) ?? [];
  return number === undefined || value === undefined ? undefined : { field: [sessionId, Option.getOrUndefined(Told(params))?.executionContextId, number].join("/"), value, isLeft: kind === "!", isRow: kind === "#" };
};

export const makeEntered = (): Entered => {
  const entries: Array<Entry> = [];
  const values = () => [...new Set(entries.flatMap(({ value, isRow }) => (isRow ? runsIn(value) : [value])))];
  const doubts = new Set<object>();
  let isLost = false;
  const misses = () => {
    const one = {};
    doubts.add(one);
    return (hasLeft: boolean) => {
      if (doubts.delete(one)) isLost ||= !hasLeft;
    };
  };
  return {
    misses,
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
    hides: (typed, marker) => {
      const long = values().flatMap(writtenAs).filter((text) => text.trim().length >= beginning);
      if (long.length === 0) return typed;
      const known = new Set(long);
      const mark = (text: string) => marker("known", known.has(text) ? text : (long.find((value) => value.startsWith(text)) ?? text));
      const beginnings = typedText(long.map((text) => [text]), 1, { mark, rows: long });
      return {
        inText: function* (text) {
          const copy = yield* typed.inText(text);
          return copy === undefined ? undefined : yield* beginnings.inText(copy);
        },
        inJson: function* (node) {
          return yield* beginnings.inJson(yield* typed.inJson(node));
        },
      };
    },
  };
};

