import { isList, type Node, NumberText, parsed, textOf } from "@ownmcp.dev/core/json-text";
import { clip, type CustodianUnavailable, type Established, type Marker, redact, type RedactedJson, type RedactedText } from "@ownmcp.dev/core/redact";
import { Effect } from "effect";
import type { Evidence } from "./attribution.ts";
import { bodyLimits, type HeldBody, isBinary, kindOf, type ObservedBody } from "./body.ts";
import { type Headers, keptAnswers, keptHeaders, typeOf } from "./headers.ts";
import type { CookieChange, CookieChanger, CookieTold } from "./cookies.ts";
import { cookieIn, type CookieSent, isSimple } from "./header-values.ts";
import type { Failure, Hop } from "./hops.ts";
import type { Message } from "./messages.ts";
import { isUnmarked, type Marks, valueMark, withMarks } from "./marks.ts";
import { credentialNames } from "./names.ts";
import { isApart, isApartIn, isApartText, isProtectedFields, isProtectedText, protectedMark, withoutProtected } from "./protected.ts";
import { longestShown, outlining } from "./outline.ts";
import { type Part, partsIn, scalar } from "./parts.ts";
import { isReleasedHeader } from "./released.ts";
import { rejoined } from "./rejoined.ts";
import { type Argument, argumentIn, isRemote, namesIn, withoutArgumentsInAddress, withoutArgumentsInBody } from "./remote.ts";
import { type Typed, typedMark } from "./typed.ts";
import { sentType, writtenFields } from "./uploads.ts";

export interface Observation {
  readonly reference: number;
  readonly at: number;
  readonly until?: number;
  readonly kind?: string;
  readonly size?: number;
  readonly sentSize?: number;
  readonly streamed?: true;
  readonly redirectedFrom?: number;
  readonly failed?: Failure;
  readonly evidence: Evidence;
  readonly positions?: number;
  readonly method: RedactedText;
  readonly address: RedactedText | null;
  readonly status: number | null;
  readonly headers: RedactedJson | null;
  readonly cookies?: ReadonlyArray<RedactedText>;
  readonly sent: ObservedBody;
  readonly received: ObservedBody;
}

export interface MessageObservation {
  readonly socket: number;
  readonly at: number;
  readonly size?: number;
  readonly sent?: ObservedBody;
  readonly received?: ObservedBody;
}

export interface CookieObservation {
  readonly at: number;
  readonly by: CookieChanger;
  readonly change: CookieChange;
  readonly request?: number;
  readonly name: RedactedText;
  readonly value?: RedactedText;
  readonly domain?: RedactedText;
  readonly path?: RedactedText;
  readonly expires?: number;
  readonly httpOnly: boolean;
  readonly reasons: ReadonlyArray<string>;
}

const positionsIn = (hop: Hop): number | undefined => {
  if (hop.sent.state !== "held" || hop.isForm === true || !/^\s*\[/u.test(hop.sent.text)) return undefined;
  const batch = parsed(hop.sent.text);
  return batch !== undefined && isList(batch) && batch.length > 0 && batch.every((element) => typeof element === "object" && element !== null) ? batch.length : undefined;
};

export const batchesIn = (hops: ReadonlyArray<Hop>): ReadonlyMap<number, number> =>
  new Map(
    hops.flatMap((hop) => {
      const positions = positionsIn(hop);
      return positions === undefined ? [] : [[hop.reference, positions] as const];
    }),
  );

const longValue = "abcdefghijklmnopqrstuvwx";

const unreadMark = "[redacted:shape]";

const longestName = 4096;

const maskedHeader = "[redacted:header]";

const marked = (text: string) => text as RedactedText;

const linked = (headers: RedactedJson, links: Readonly<Record<string, RedactedText>>): RedactedJson => {
  const copy: unknown = structuredClone(headers);
  const sent = Object(Reflect.get(Object(copy), "sent"));
  for (const [name, link] of Object.entries(links)) if (Object.hasOwn(sent, name)) sent[name] = link;
  return copy as RedactedJson;
};

const methodOf = (method: string) => marked(/^[A-Z]{1,16}$/u.test(method) ? method : "OTHER");

const partsOf = (address: string): ReadonlyArray<string> => /^([^?#]*)(\?[^#]*)?(#.*)?$/su.exec(address)?.slice(1).filter((part) => part !== undefined) ?? [];

const fieldsOf = (form: string) => [...new URLSearchParams(form)].map(([name, value]) => [name.split(/[.[\]]/u).findLast((part) => part !== "") ?? name, value] as const);

const withheld = (state: Exclude<ObservedBody["state"], "complete" | "cut" | "outline">): ObservedBody => ({ state });

const bareBody = (body: HeldBody): ObservedBody => withheld(body.state === "held" ? "unavailable" : body.state);

const isLeftOut = ({ state }: ObservedBody) => state === "unsupported" || state === "overLimit";

const sizeOf = ({ size }: Pick<Hop, "size">, body: ObservedBody) => (size !== undefined && isLeftOut(body) ? { size } : {});

const sentSizeOf = ({ sentSize }: Pick<Hop, "sentSize">, body: ObservedBody) => (sentSize !== undefined && isLeftOut(body) ? { sentSize } : {});

export const bareOf = (hop: Hop, evidence: Evidence): Observation => ({
  reference: hop.reference,
  at: Math.round(hop.at),
  ...(hop.ended === undefined ? {} : { until: Math.round(hop.ended) }),
  ...(/^[A-Za-z]{1,32}$/u.test(hop.type) ? { kind: hop.type } : {}),
  ...sizeOf(hop, bareBody(hop.received)),
  ...sentSizeOf(hop, bareBody(hop.sent)),
  ...(hop.streamed === undefined ? {} : { streamed: hop.streamed }),
  ...(hop.redirectedFrom === undefined ? {} : { redirectedFrom: hop.redirectedFrom }),
  ...(hop.failure === undefined ? {} : { failed: hop.failure }),
  evidence,
  method: methodOf(hop.method),
  address: null,
  status: hop.status,
  headers: null,
  sent: bareBody(hop.sent),
  received: bareBody(hop.received),
});

const messageOf = ({ socket, at, isSent, size }: Message, body: ObservedBody): MessageObservation => ({ socket, at: Math.round(at), ...sizeOf({ size }, body), ...(isSent ? { sent: body } : { received: body }) });

export const bareMessage = (message: Message): MessageObservation => messageOf(message, bareBody(message.content));

export interface Observing {
  readonly comparison: Established;
  readonly marker: Marker;
  readonly marks: Marks;
  readonly typed: Typed;
  readonly cookies: { readonly sentWith: (hop: Hop) => ReadonlyArray<CookieSent> | undefined; readonly values: () => ReadonlySet<string> | undefined };
}

export const observing = ({ comparison, marker, marks, typed, cookies }: Observing) => {
  const redacted = (text: string) => redact(text, comparison, credentialNames, marker);

  const markOf = (value: string) => `[value:${marks.of(value)}]`;

  const inJson = (text: string, node: Node) =>
    Effect.gen(function* () {
      if (isApart(node)) return protectedMark;
      const kept = withoutProtected(node);
      const copy: string = yield* redacted(kept === node ? text : textOf(kept));
      const read = parsed(copy);
      if (read === undefined) return undefined;
      const last = typed.inJson(read);
      return last === read ? copy : textOf(last);
    });

  const inPlain = (text: string, isProtected: boolean) => (isProtected ? Effect.succeed(protectedMark) : Effect.map(redacted(text), typed.inText));

  const inHeader = (name: string, value: string) => {
    const cut = [/[?#<>]/gu, /[?#<>"'\s]/gu].flatMap((ends) => fieldsOf(value.replaceAll(ends, "&")));
    const fields = [...cut, ...fieldsOf(`=${value.replaceAll("&", "%26")}`)];
    return Effect.map(inPlain(value, isProtectedFields(fields)), (copy) => (copy === undefined ? typedMark : isReleasedHeader(name, copy) ? copy : (withMarks(copy, marks) ?? unreadMark)));
  };

  const inParts = (split: string, type: string | undefined) =>
    Effect.gen(function* () {
      const text = rejoined(split);
      const parts = partsIn(text, type);
      if (parts === undefined) return undefined;
      if (isProtectedText(text) || isApartText(text) || isApartIn(parts.flatMap(({ node }) => (node === undefined ? [] : [node]))) || parts.some(({ node }) => node !== undefined && withoutProtected(node) !== node)) return protectedMark;
      const copy: string = yield* redacted(text);
      const read = partsIn(copy, type);
      if (read === undefined || read.length === 0) return read === undefined ? undefined : typed.inText(copy);
      const copies: Array<string> = [];
      let at = 0;
      for (const { start, end, node } of read) {
        const written = copy.slice(start, end);
        const last = node === undefined ? typed.inText(written) : typed.inJson(node);
        if (last === undefined) return undefined;
        copies.push(copy.slice(at, start), node === undefined ? String(last) : last === node ? written : textOf(last));
        at = end;
      }
      return copies.join("") + copy.slice(at);
    });

  const isReadable = ({ text, node }: Argument) =>
    Effect.gen(function* () {
      if (isApart(node) || withoutProtected(node) !== node) return false;
      if (typed.inText(text) !== text || typed.inJson(node) !== node || !isUnmarked(text)) return false;
      const probe = textOf(Object.fromEntries(namesIn(node).map((name) => [name, longValue])));
      return (yield* redacted(text)) === text && (yield* redacted(probe)) === probe;
    });

  const inAddress = (address: string) =>
    Effect.gen(function* () {
      const [place = "", ...parts] = partsOf(address);
      const kept = parts.map((part) => (isProtectedFields([...fieldsOf(part.slice(1)), ...fieldsOf(part.slice(part.indexOf("?") + 1))]) ? `${part.slice(0, 1)}${protectedMark}` : part));
      const copy = typed.inText(yield* redacted([place, ...kept].join("")));
      const found = copy === undefined ? undefined : argumentIn(copy);
      const argument = found !== undefined && (yield* isReadable(found)) ? found : undefined;
      const whole = copy === undefined || !isRemote(address) ? copy : withoutArgumentsInAddress(copy, argument, markOf);
      return { address: marked(whole === undefined ? typedMark : (withMarks(whole, marks, argument === undefined ? [] : [argument.inAddress]) ?? unreadMark)), argument };
    });

  const bodyOf = (body: HeldBody, type: string | undefined, isOfRemote: boolean, argument?: Argument): Effect.Effect<ObservedBody, CustodianUnavailable> =>
    Effect.gen(function* () {
      if (body.state !== "held") return withheld(body.state);
      const kind = kindOf(type);
      if (kind === undefined || (kind === "bytes" && isBinary(body.text))) return withheld("unsupported");
      const read = parsed(body.text);
      const node = kind === "form" && (typeof read !== "object" || read === null || read instanceof NumberText) ? undefined : read;
      const isForm = kind === "form" && !/\s/u.test(body.text.trim());
      const parts = node !== undefined || isForm ? [] : kind === "form" ? undefined : partsIn(body.text, type);
      if (parts === undefined || (kind === "json" && node === undefined && parts.length === 0 && !scalar.test(body.text.trim()))) return withheld("invalid");
      const copy = yield* node !== undefined ? inJson(body.text, node) : isForm ? inPlain(body.text, isProtectedFields(fieldsOf(body.text))) : inParts(body.text, type);
      const whole = copy === undefined || !isOfRemote ? copy : withoutArgumentsInBody(copy, argument, markOf);
      const last = whole === undefined ? undefined : withMarks(whole, marks, argument === undefined ? [] : [argument.inAnswer]);
      if (last === undefined) return withheld("invalid");
      const text = clip(marked(last), bodyLimits.decoded);
      const observed: ObservedBody = { state: text.length === last.length && body.isPart !== true ? "complete" : "cut", text };
      return observed;
    }).pipe(Effect.catchDefect(() => Effect.succeed(withheld("invalid"))));

  const inMasked = (name: string, value: string) =>
    Effect.gen(function* () {
      const values = cookies.values();
      if (values === undefined || !isSimple(name, value, values)) return maskedHeader;
      return typed.inText(value) === value && (yield* redacted(value)) === value ? value : maskedHeader;
    });

  const linksIn = (hop: Hop) =>
    Effect.gen(function* () {
      const links: Record<string, RedactedText> = {};
      const sent = cookies.sentWith(hop) ?? [];
      for (const [name, value] of Object.entries(hop.headers)) {
        const found = keptHeaders.has(name.toLowerCase()) ? undefined : cookieIn(value, sent);
        if (found !== undefined) links[name] = marked(`${found.scheme}[cookie:${yield* inName(found.cookie)}:${found.form}]`);
      }
      return links;
    });

  const headersOf = (headers: Headers, keeps: (name: string) => boolean, other: (name: string, value: string) => Effect.Effect<string, CustodianUnavailable> = () => Effect.succeed(maskedHeader)) =>
    Effect.map(
      Effect.forEach(
        Object.entries(headers),
        ([name, value]) => (keeps(name.toLowerCase()) ? Effect.map(inHeader(name, value), (copy) => [name, copy] as const) : Effect.map(other(name, value), (copy) => [name, copy] as const)),
      ),
      (entries) => Object.fromEntries(entries),
    );

  const inName = (text: string): Effect.Effect<RedactedText, CustodianUnavailable> =>
    text.length > longestName ? Effect.succeed(marked(unreadMark)) : Effect.map(redacted(text), (copy) => marked(typed.inText(copy) ?? typedMark));

  const inPlace = (text: string) => Effect.map(inName(text), (copy) => marked(withMarks(copy, marks) ?? unreadMark));

  const inField = (text: string) => Effect.map(inName(text), (copy) => marked(withMarks(`${copy}=x`, marks)?.slice(0, -2) ?? unreadMark));

  const outline = outlining({ nameOf: inField, markOf: (value) => valueMark(marks, value) });

  const cookie = ({ at, by, change, name, value, domain, path, expires, httpOnly, reasons }: CookieTold, request: number | undefined, isOutline: boolean): Effect.Effect<CookieObservation> => {
    const bare: CookieObservation = {
      at,
      by,
      change,
      ...(request === undefined ? {} : { request }),
      name: marked(unreadMark),
      httpOnly,
      reasons: reasons.filter((reason) => /^[A-Za-z]{1,40}$/u.test(reason)),
    };
    return Effect.gen(function* () {
      return {
        ...bare,
        name: yield* ofCookie(name, isOutline),
        ...(change === "deleted" ? {} : { value: marked(valueMark(marks, value)) }),
        ...(domain === undefined ? {} : { domain: yield* inPlace(domain) }),
        ...(path === undefined ? {} : { path: isOutline ? marked(outline.ofPath(path)) : yield* inPlace(path) }),
        ...(expires === undefined ? {} : { expires: Math.round(expires) }),
      };
    }).pipe(
      Effect.catchTag("CustodianUnavailable", () => Effect.succeed(bare)),
      Effect.catchDefect(() => Effect.succeed(bare)),
    );
  };

  const names = new Map<string, RedactedText>();

  const ofCookie = (name: string, isOutline: boolean) => (isOutline && name.length > longestShown ? Effect.succeed(marked(valueMark(marks, name))) : inName(name));

  const namesOf = (sent: ReadonlyArray<CookieSent>, isOutline: boolean) =>
    Effect.forEach([...new Set(sent.map(({ name }) => name))], (name) => {
      const before = names.get(name);
      return before === undefined ? Effect.tap(ofCookie(name, isOutline), (read) => Effect.sync(() => void names.set(name, read))) : Effect.succeed(before);
    });

  const request = (hop: Hop, evidence: Evidence, positions: number | undefined): Effect.Effect<Observation, CustodianUnavailable> =>
    Effect.gen(function* () {
      const sent = yield* headersOf(hop.headers, (name) => keptHeaders.has(name), inMasked);
      const { address, argument } = yield* inAddress(hop.address);
      const withCookies = cookies.sentWith(hop);
      const received = yield* headersOf(hop.answered, (name) => keptAnswers.has(name));
      const body = yield* bodyOf(hop.received, typeOf(hop.answered), isRemote(hop.address), argument);
      const sentBody: ObservedBody = hop.sent.state === "held" && hop.isForm === true && isProtectedFields(fieldsOf(writtenFields(hop.sent.text))) ? { state: "complete", text: marked(protectedMark) } : yield* bodyOf(hop.sent, sentType(hop), isRemote(hop.address));
      return {
        ...bareOf(hop, evidence),
        ...sizeOf(hop, body),
        ...sentSizeOf(hop, sentBody),
        ...(positions === undefined ? {} : { positions }),
        address,
        headers: linked(yield* redact({ sent, received }, comparison, [], marker), yield* linksIn(hop)),
        ...(withCookies === undefined ? {} : { cookies: yield* namesOf(withCookies, false) }),
        sent: sentBody,
        received: body,
      };
    }).pipe(Effect.catchDefect(() => Effect.succeed(bareOf(hop, evidence))));

  const outlineOf = (body: HeldBody, type: string | undefined) =>
    Effect.gen(function* () {
      if (body.state !== "held") return withheld(body.state);
      const text = yield* outline.ofBody(body.text, type);
      if (text === undefined) return withheld("unsupported");
      const shown: ObservedBody = Buffer.byteLength(text) > bodyLimits.decoded ? withheld("overLimit") : { state: "outline", text: marked(text) };
      return shown;
    });

  const outlined = (hop: Hop, evidence: Evidence): Effect.Effect<Observation, CustodianUnavailable> =>
    Effect.gen(function* () {
      const address = yield* outline.ofAddress(hop.address);
      const withCookies = cookies.sentWith(hop);
      const headers = { sent: yield* outline.ofHeaders(hop.headers), received: yield* outline.ofHeaders(hop.answered) };
      return {
        ...bareOf(hop, evidence),
        address: address === undefined ? null : marked(address),
        headers: yield* redact(headers, comparison, [], marker),
        ...(withCookies === undefined ? {} : { cookies: yield* namesOf(withCookies, true) }),
        sent: yield* outlineOf(hop.sent, sentType(hop)),
        received: yield* outlineOf(hop.received, typeOf(hop.answered)),
      };
    }).pipe(Effect.catchDefect(() => Effect.succeed(bareOf(hop, evidence))));

  const message = (carried: Message, isOutline: boolean): Effect.Effect<MessageObservation, CustodianUnavailable> =>
    Effect.map(isOutline ? outlineOf(carried.content, undefined) : bodyOf(carried.content, undefined, false), (body) => messageOf(carried, body)).pipe(Effect.catchDefect(() => Effect.succeed(bareMessage(carried))));

  return { request, outlined, cookie, message };
};
