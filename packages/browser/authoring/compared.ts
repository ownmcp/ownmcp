import { type Credential, fromMaskedHeader, fromSetCookie, valuesUnderNames } from "@ownmcp.dev/core/redact";
import { Effect, Option, Schema } from "effect";
import type { Event } from "../supervisor.ts";
import { bodyLimits } from "./body.ts";
import { HeaderFields, type Headers, keptAnswers, keptHeaders } from "./headers.ts";
import type { Hop } from "./hops.ts";
import type { Message } from "./messages.ts";
import { codesIn, issuing, taughtNames } from "./names.ts";
import { isPlain } from "./plain.ts";
import { rejoined } from "./rejoined.ts";
import { makeRoom } from "./room.ts";
import { decodings } from "./typed.ts";

const httpOnly = /;\s*httponly\s*(?:;|$)/iu;

export interface Learnt {
  readonly credentials: ReadonlyArray<Credential>;
  readonly isNamed: (value: string) => boolean;
}

export interface Compared {
  readonly learn: (event: Event) => void;
  readonly cookie: (name: string, value: string) => void;
  readonly passing: (event: Event) => void;
  readonly posted: (text: string) => Effect.Effect<void>;
  readonly credentials: (hops: ReadonlyArray<Hop>, messages: ReadonlyArray<Message>) => Effect.Effect<Learnt | undefined>;
  readonly used: () => number;
  readonly clear: () => void;
}

const Sent = Schema.decodeUnknownOption(Schema.Struct({ request: Schema.Struct({ headers: HeaderFields }), redirectResponse: Schema.optionalKey(Schema.Struct({ headers: HeaderFields })) }));
const Written = Schema.decodeUnknownOption(Schema.Struct({ request: Schema.Struct({ url: Schema.String, postData: Schema.optionalKey(Schema.String) }) }));
const Answered = Schema.decodeUnknownOption(Schema.Struct({ response: Schema.Struct({ headers: HeaderFields }) }));
const Opened = Schema.decodeUnknownOption(Schema.Struct({ url: Schema.String }));
const Shaken = Schema.decodeUnknownOption(Schema.Struct({ request: Schema.Struct({ headers: HeaderFields }) }));
const Framed = Schema.decodeUnknownOption(Schema.Struct({ response: Schema.Struct({ opcode: Schema.Literals([1, 2]), payloadData: Schema.String }) }));
const Extra = Schema.decodeUnknownOption(Schema.Struct({ headers: HeaderFields }));

export const usedFrom = 8;

const issuedFrom = 16;

const setByBrowser = (name: string) =>
  /^(?:sec-(?!websocket-protocol$)|if-)/u.test(name) || ["accept-encoding", "cache-control", "connection", "content-length", "dnt", "host", "origin", "pragma", "priority", "purpose", "range", "referer", "te", "upgrade-insecure-requests", "user-agent"].includes(name);

const mixed = (value: string) => /\d/u.test(value) && /[a-z]/u.test(value) && /[A-Z]/u.test(value);

const addresses = /[a-z][a-z\d+.-]{0,30}:\/\/[^\s"'<>|,;]+/giu;

const isAddress = (value: string) => /^[a-z][a-z\d+.-]*:\/\//iu.test(value) || (value.startsWith("/") && !mixed(value.split(/[?#]/u)[0] ?? ""));

export const isHeld = (before: Credential | undefined, found: Credential) => before !== undefined && (before.identified || !found.identified) && (before.isCode !== true || found.isCode === true);

export const makeCompared = (): Compared => {
  const room = makeRoom(bodyLimits.compared);
  const known = new Map<string, Credential>();
  const texts: Array<string> = [];
  const sent = new Set<string>();
  let complete = true;

  const credential = (found: Credential) => {
    const before = known.get(found.value);
    if (isHeld(before, found)) return;
    if (before === undefined && !room.take(found.value.length)) complete = false;
    else known.set(found.value, found);
  };

  const written = (text: string) => {
    if (room.take(text.length)) texts.push(text);
    else complete = false;
  };

  const withoutAddresses = (text: string) =>
    text.replace(addresses, (address) => {
      written(address);
      return " ";
    });

  const teach = (value: string, from: number, isNamed: boolean, taught = (text: string) => void sent.add(text)) => {
    const learnt = (text: string) => {
      credential({ value: text, identified: true });
      taught(text);
    };
    const read = decodings(value)?.map(({ text }) => text);
    if (read === undefined) {
      complete = false;
      return;
    }
    if (isNamed || !read.some(isPlain)) for (const text of read) if (text.length >= from) learnt(text);
    for (const text of read.length > 1 ? read.slice(1) : read) for (const piece of withoutAddresses(text).split(/[^\w+/~-]+/u)) if (piece !== value && piece.length >= Math.max(from, usedFrom) && !isPlain(piece)) learnt(piece);
  };

  const cookie = (name: string, value: string) => teach(value, usedFrom, issuing.test(name));

  const inHeader = (pair: string) => {
    const at = pair.indexOf("=");
    cookie(pair.slice(0, Math.max(at, 0)), pair.slice(at + 1).trim());
  };

  const header = (key: string, value: string, from: number, spaced: boolean) => {
    for (const { value: found } of fromMaskedHeader(key, value)) teach(found, from, issuing.test(key) && (spaced || !/\s/u.test(found)));
  };

  const authorization = (key: string, value: string) => {
    for (const { value: found } of fromMaskedHeader(key, value)) {
      teach(found, 1, true);
      if (!/^basic\s/iu.test(value)) continue;
      const pair = Buffer.from(found, "base64").toString();
      const at = pair.indexOf(":");
      for (const part of [pair.slice(0, Math.max(at, 0)), pair.slice(at + 1)]) teach(part, usedFrom, true);
    }
  };

  const used = (headers: Headers) => {
    for (const [name, value] of Object.entries(headers)) {
      const key = name.toLowerCase();
      if (keptHeaders.has(key) || setByBrowser(key) || key.startsWith(":")) continue;
      if (key === "cookie") value.split(";").forEach(inHeader);
      else if (key.endsWith("authorization")) authorization(key, value);
      else if (!issuing.test(key) && isAddress(value)) written(value);
      else header(key, value, usedFrom, true);
    }
  };

  const issued = (headers: Headers) => {
    for (const [name, value] of Object.entries(headers)) {
      const key = name.toLowerCase();
      if (key === "set-cookie") for (const line of value.split("\n")) for (const { value: found } of fromSetCookie(line)) teach(found, usedFrom, issuing.test(line.split("=")[0] ?? "") || httpOnly.test(line));
      else if (!keptAnswers.has(key) && !key.startsWith("access-control-")) {
        const from = issuing.test(key) ? usedFrom : issuedFrom;
        for (const line of value.split("\n").map((one) => one.trim())) if (issuing.test(key) ? !line.includes("://") : !isAddress(line)) header(key, line, from, false);
      }
    }
  };

  const learn = (event: Event) => {
    switch (event.method) {
      case "Network.requestWillBeSent": {
        const sent = Option.getOrUndefined(Sent(event.params));
        used(sent?.request.headers ?? {});
        return issued(sent?.redirectResponse?.headers ?? {});
      }
      case "Network.requestWillBeSentExtraInfo":
        return used(Option.getOrUndefined(Extra(event.params))?.headers ?? {});
      case "Network.responseReceived":
        return issued(Option.getOrUndefined(Answered(event.params))?.response.headers ?? {});
      case "Network.responseReceivedExtraInfo":
        return issued(Option.getOrUndefined(Extra(event.params))?.headers ?? {});
      case "Page.downloadWillBegin":
      case "Page.windowOpen":
      case "Page.frameRequestedNavigation":
      case "Network.webSocketCreated":
        return written(Option.getOrUndefined(Opened(event.params))?.url ?? "");
      case "Network.webSocketWillSendHandshakeRequest":
        return used(Option.getOrUndefined(Shaken(event.params))?.request.headers ?? {});
      case "Network.webSocketHandshakeResponseReceived":
        return issued(Option.getOrUndefined(Answered(event.params))?.response.headers ?? {});
      case "Network.webSocketFrameSent": {
        const { opcode, payloadData = "" } = Option.getOrUndefined(Framed(event.params))?.response ?? {};
        return written(opcode === 2 ? Buffer.from(payloadData, "base64").toString() : payloadData);
      }
      default:
        return undefined;
    }
  };

  const named = (text: string, from: number) =>
    Effect.map(valuesUnderNames(text, taughtNames), (values) => {
      for (const value of values) codesIn(value).forEach(credential);
      for (const value of values) if (!value.includes("://") && codesIn(value).length === 0) teach(value, usedFrom, value.length >= from && (from === usedFrom || !/\s/u.test(value)), () => {});
    });

  return {
    learn,
    cookie,
    posted: (text) => named(text, usedFrom),
    passing: (event) => {
      const request = Option.getOrUndefined(Written(event.params))?.request;
      if (request === undefined || !/^https?:/iu.test(request.url)) return;
      written(request.url);
      if (request.postData !== undefined) written(request.postData);
    },
    credentials: (hops, messages) =>
      Effect.gen(function* () {
        for (const text of texts) yield* named(text, usedFrom);
        for (const { address, sent, received } of hops) {
          yield* named(address, usedFrom);
          if (sent.state === "held") yield* named(sent.text, usedFrom);
          if (received.state === "held") yield* named(rejoined(received.text), issuedFrom);
        }
        for (const { content, isSent } of messages) if (!isSent && content.state === "held") yield* named(rejoined(content.text), issuedFrom);
        return complete ? { credentials: [...known.values()], isNamed: (value) => known.has(value) && !sent.has(value) } : undefined;
      }),
    used: room.used,
    clear: () => {
      complete = false;
      known.clear();
      sent.clear();
      texts.length = 0;
      room.clear();
    },
  };
};
