import { type Credential, type Marker, undivided } from "@ownmcp.dev/core/redact";
import { Effect, Option, Schema } from "effect";
import type { Event, Generation } from "../supervisor.ts";
import { cardSpellings, isCard } from "./cards.ts";
import { codesIn } from "./names.ts";
import { beginning, type Typed, typedText } from "./typed.ts";

const world = "ownmcp-entered";

const binding = "entered";

const heldFrom = 4;

const wordFrom = 8;

const controls = ["checkbox", "radio", "submit", "button", "reset", "image", "range", "color", "file"] as const;

const wordless: ReadonlySet<string> = new Set([...controls, "date", "datetime-local", "month", "week", "time"]);

const closedField = "?";

const Told = Schema.decodeUnknownOption(Schema.Struct({ name: Schema.Literal(binding), payload: Schema.String, executionContextId: Schema.Number }));

interface PageElement {
  readonly tagName: string;
  readonly shadowRoot: PageFields | null;
}

interface PageField extends PageElement {
  readonly type: string;
  readonly value: string;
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
  readonly closed: Map<number, WeakRef<object>>;
  readonly told: Set<number>;
  last: number;
}

declare const document: PageFields & { readonly readyState: string };
declare const addEventListener: (kind: string, heard: (event: PageEvent) => void, options: true | { readonly once: true }) => void;
declare const removeEventListener: typeof addEventListener;

const hearsInPage = (told: string, isCard: (text: string) => boolean, controls: ReadonlyArray<string>, closedField: string) => {
  const held: { enteredBefore?: () => void; enteredSeen?: Seen; [name: string]: unknown } = globalThis;
  if (Object.hasOwn(held, "enteredBefore")) held.enteredBefore?.();
  const isFirst = !Object.hasOwn(held, "enteredSeen");
  const seen: Seen = (isFirst ? undefined : held.enteredSeen) ?? { secrets: new WeakSet(), numbers: new WeakMap(), closed: new Map(), told: new Set(), last: 0 };
  Object.defineProperty(held, "enteredSeen", { value: seen, configurable: true });
  Object.defineProperty(held, "enteredClosed", { value: (number: number) => seen.closed.get(number)?.deref(), configurable: true });
  const secret = /(?:^|\s)(?:one-time-code|current-password|new-password|cc-number|cc-csc)(?:\s|$)/;
  const named = /one.?time|otp|einmal|passcode|password|passwort|kennwort|^\s*code\s*$|(?:^|[^a-z])pin(?:[^a-z]|$)|(?:verif\w*|security|confirm\w*|best\S*|login|sms|2fa|mfa).?code/i;
  const [longest, again] = [4096, 100];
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
  const isSecret = (field: PageField) => {
    if (field.type === "password" || secret.test(field.autocomplete) || [field.name, field.id, field.placeholder, field.getAttribute("aria-label") ?? "", ...[...(field.labels ?? [])].map(({ textContent }) => textContent ?? "")].some((text) => named.test(text))) seen.secrets.add(field);
    return seen.secrets.has(field);
  };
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
  const looks = (row: ReadonlyArray<PageField>, isLeft: boolean) => {
    const [first] = row;
    if (first === undefined || first.value === "") return;
    const value = row.map((one) => one.value.slice(0, longest + 1)).join("");
    if (row.length < 4 && !row.some(isSecret) && !isCard(value)) return;
    waiting.push(value.length > longest ? "" : `${numberOf(first)}${isLeft && row.length === 1 ? "!" : " "}${value}`);
    tells();
  };
  const looksAtAll = (isLeft: boolean) => {
    for (const row of rowsIn(fieldsIn(document))) looks(row, isLeft);
  };
  const isOpen = (node: object | undefined) => node === undefined || ("tagName" in node && /^(?:INPUT|TEXTAREA|SELECT)$/.test(String(node.tagName))) || ("isContentEditable" in node && node.isContentEditable === true);
  const heard = (event: PageEvent) => {
    const [node] = event.composedPath();
    if (event.type === "paste") setTimeout(() => looksAtAll(false));
    else if (isField(node)) return looks((node.value.length === 1 ? rowsIn(fieldsIn(document)).find((row) => row.includes(node)) : undefined) ?? [node], event.type === "change");
    if (node === undefined || !event.isTrusted || isOpen(node) || event.type === "change" || (event.type === "paste" && "tagName" in node && node.tagName === "BODY")) return;
    if ("inputType" in event) waiting.push("");
    else {
      const number = numberOf(node);
      if (seen.told.has(number)) return;
      seen.told.add(number);
      setTimeout(() => seen.told.delete(number), again);
      seen.closed.set(number, new WeakRef(node));
      waiting.push(`${closedField}${number}`);
    }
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

export const hearing = { method: "Page.addScriptToEvaluateOnNewDocument", params: { source: `(${hearsInPage.toString()})(${[binding, controls, closedField].map((given) => JSON.stringify(given)).toSpliced(1, 0, isCard.toString()).join()})`, worldName: world, runImmediately: true } } as const;

export const answering = { method: "Runtime.addBinding", params: { name: binding, executionContextName: world } } as const;

const writtenAs = (text: string) => [...new Set([text, text.trim(), ...(isCard(text) ? cardSpellings(text) : /^\d(?:[ -]?\d)+$/u.test(text) ? [text.replace(/\D/gu, "")] : []), undivided(text) ?? text])];

const Found = Schema.decodeUnknownEffect(Schema.Struct({ result: Schema.Struct({ objectId: Schema.String }) }));

const Described = Schema.decodeUnknownEffect(Schema.Struct({ node: Schema.Unknown }));

const isList = (value: unknown): value is ReadonlyArray<unknown> => Array.isArray(value);

const listOf = (node: unknown, name: string): ReadonlyArray<unknown> => {
  const list: unknown = Reflect.get(Object(node), name);
  return isList(list) ? list : [];
};

const typeIn = (attributes: ReadonlyArray<unknown>) => String(attributes[attributes.findIndex((name, at) => at % 2 === 0 && name === "type") + 1] ?? "").toLowerCase();

const takesText = (node: unknown): boolean => {
  const name: unknown = Reflect.get(Object(node), "nodeName");
  if (name === "TEXTAREA" || (name === "INPUT" && !wordless.has(typeIn(listOf(node, "attributes"))))) return true;
  return [...listOf(node, "shadowRoots"), ...listOf(node, "children")].some(takesText);
};

const isClosed = (root: unknown) => Reflect.get(Object(root), "shadowRootType") === "closed";

export interface Doubt {
  readonly session: string | undefined;
  readonly context: number;
  readonly number: number;
  readonly settles: (isCertain: boolean) => void;
}

export const looksInside = (call: Generation["call"], { session, context, number, settles }: Doubt): Effect.Effect<void> =>
  Effect.gen(function* () {
    const { result } = yield* Effect.flatMap(call("Runtime.evaluate", { expression: `enteredClosed(${number})`, contextId: context }, session), Found);
    const { node } = yield* Effect.flatMap(call("DOM.describeNode", { objectId: result.objectId, depth: -1, pierce: true }, session), Described);
    yield* Effect.ignore(call("Runtime.releaseObject", { objectId: result.objectId }, session));
    return !listOf(node, "shadowRoots").filter(isClosed).some(takesText);
  }).pipe(
    Effect.orElseSucceed(() => false),
    Effect.onInterrupt(() => Effect.sync(() => settles(false))),
    Effect.map(settles),
  );

export interface Entered {
  readonly see: (event: Event) => Doubt | undefined;
  readonly misses: () => (hasLeft: boolean) => void;
  readonly isWhole: () => boolean;
  readonly isLost: () => boolean;
  readonly credentials: () => ReadonlyArray<Credential>;
  readonly hides: (typed: Typed, marker: Marker) => Typed;
  readonly clear: () => void;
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
  let [isLost, isOpen] = [false, true];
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
    clear: () => {
      [isLost, isOpen] = [true, false];
      entries.length = 0;
    },
    see: (event) => {
      const { payload, executionContextId: context = 0 } = (event.method === "Runtime.bindingCalled" ? Option.getOrUndefined(Told(event.params)) : undefined) ?? {};
      if (payload === undefined || !isOpen) return undefined;
      if (payload.startsWith(closedField)) return { session: event.sessionId, context, number: Number(payload.slice(closedField.length)), settles: misses() };
      const entry = entryIn(event, payload);
      if (entry === undefined) isLost = true;
      else {
        const at = entries.findLastIndex(({ field }) => field === entry.field);
        const before = entries[at];
        if (!entry.isLeft && before?.value.startsWith(entry.value) === true) return undefined;
        if (before !== undefined && !before.isLeft && entry.value.startsWith(before.value)) entries.splice(at, 1);
        if (!entries.some(({ field, value }) => field === entry.field && value === entry.value)) entries.push(entry);
      }
      return undefined;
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

