import { createHash } from "node:crypto";
import { Option, Schema } from "effect";
import type { Event } from "../supervisor.ts";
import { expiryOf, serverTimeOf } from "./expiry.ts";
import { type CookieSent, formsOf } from "./header-values.ts";
import { HeaderFields } from "./headers.ts";
import { issuing } from "./names.ts";
import type { Room } from "./room.ts";

export type CookieChange = "set" | "deleted" | "refused" | "withheld";

export interface Asking {
  readonly session: string;
  readonly request: string;
  readonly occurrence: number;
}

export interface CookieTold {
  readonly at: number;
  readonly change: CookieChange;
  readonly name: string;
  readonly value: string;
  readonly domain?: string;
  readonly path?: string;
  readonly expires?: number;
  readonly reasons: ReadonlyArray<string>;
}

export interface CookieSeen extends CookieTold {
  readonly asking: Asking | undefined;
}

export interface Cookies {
  readonly see: (event: Event, now: number) => void;
  readonly list: () => ReadonlyArray<CookieSeen>;
  readonly sentWith: (asking: Asking) => ReadonlyArray<CookieSent>;
  readonly values: () => ReadonlySet<string> | undefined;
  readonly dropped: () => number;
  readonly stop: () => void;
}

const Requested = Schema.decodeUnknownOption(Schema.Struct({ requestId: Schema.String, redirectResponse: Schema.optionalKey(Schema.Unknown), redirectHasExtraInfo: Schema.optionalKey(Schema.Boolean) }));
const Responded = Schema.decodeUnknownOption(Schema.Struct({ requestId: Schema.String, hasExtraInfo: Schema.optionalKey(Schema.Boolean) }));
const Reasons = Schema.Array(Schema.String);
const Received = Schema.decodeUnknownOption(
  Schema.Struct({ requestId: Schema.String, headers: HeaderFields, blockedCookies: Schema.optionalKey(Schema.Array(Schema.Struct({ cookieLine: Schema.String, blockedReasons: Reasons }))) }),
);
const Stored = Schema.Struct({ name: Schema.String, value: Schema.String, domain: Schema.optionalKey(Schema.String), path: Schema.optionalKey(Schema.String), expires: Schema.optionalKey(Schema.Number) });
const Sent = Schema.decodeUnknownOption(Schema.Struct({ requestId: Schema.String, associatedCookies: Schema.optionalKey(Schema.Array(Schema.Struct({ cookie: Stored, blockedReasons: Reasons }))) }));

interface Step {
  isTold: boolean;
}

interface Chain {
  readonly session: string;
  readonly request: string;
  readonly steps: Array<Step>;
  readonly asked: Array<ReadonlyArray<CookieTold>>;
  readonly sent: Array<ReadonlyArray<CookieSent>>;
  readonly answered: Array<ReadonlyArray<CookieTold>>;
}

const elsewhere = new Set(["NotOnPath", "DomainMismatch"]);

const fieldOf = (field: string, name = ""): readonly [string, string] => {
  const at = field.indexOf("=");
  return at < 0 ? [name, name === "" ? field.trim() : ""] : [field.slice(0, at).trim(), field.slice(at + 1).trim()];
};

const readLine = (line: string, now: number, server: number) => {
  const [pair = "", ...rest] = line.split(";");
  const [name, value] = fieldOf(pair);
  const attributes = new Map(rest.map((field) => fieldOf(field, field.trim())).map(([key, of]) => [key.toLowerCase(), of]));
  const [expires, domain, path] = [expiryOf(attributes, now, server), attributes.get("domain"), attributes.get("path")];
  const isOver = expires !== undefined && expires <= now;
  return { isOver, cookie: { name, value, ...(domain === undefined ? {} : { domain }), ...(path === undefined ? {} : { path }), ...(expires === undefined || isOver ? {} : { expires }) } };
};

const written = (bytes: string) => {
  const text = /^[\0-\u00ff]*$/u.test(bytes) ? Buffer.from(bytes, "latin1").toString() : bytes;
  return text.includes("\ufffd") ? bytes : text;
};

const linesIn = (headers: Readonly<Record<string, string>>) =>
  Object.entries(headers)
    .filter(([name]) => name.toLowerCase() === "set-cookie")
    .flatMap(([, lines]) => lines.split(/[\r\n]+/u))
    .map((line) => written(line).trim())
    .filter((line) => line !== "");

const sizeOf = (told: ReadonlyArray<CookieTold>) => told.reduce((sum, one) => sum + JSON.stringify(one).length, 0);

const sameness = ({ name, value, domain, path, reasons }: CookieTold) => createHash("sha256").update(JSON.stringify([name, value, domain, path, reasons])).digest("base64");

const samenessSize = 44;

export const makeCookies = (room: Room, learn: (name: string, value: string) => void): Cookies => {
  const chains = new Map<string, Chain>();
  const withheld = new Set<string>();
  const learnt = new Map<string, boolean>();
  const jar = new Map<string, CookieSent>();
  const values = new Set<string>();
  let [dropped, isStopped, isWhole] = [0, false, true];

  const chainOf = (event: Event, request: string) => {
    const session = event.sessionId ?? "";
    const key = `${session}/${request}`;
    const chain = chains.get(key) ?? { session, request, steps: [], asked: [], sent: [], answered: [] };
    chains.set(key, chain);
    return chain;
  };

  const noted = ({ name, value }: CookieSent) => {
    const isNamed = issuing.test(name);
    const before = learnt.get(value);
    if (before === true || before === isNamed) return true;
    learn(name, value);
    const forms = before === undefined ? formsOf(value) : [];
    if (!room.take(forms.reduce((size, form) => size + form.length, 0))) isWhole = false;
    else {
      learnt.set(value, isNamed);
      for (const form of forms) values.add(form);
    }
    return learnt.has(value);
  };

  const shared = ({ name, value }: CookieSent): ReadonlyArray<CookieSent> => {
    const key = JSON.stringify([name, value]);
    const before = jar.get(key);
    if (before !== undefined) return [before];
    if (!room.take(key.length)) {
      isWhole = false;
      return [];
    }
    const cookie = { name, value };
    jar.set(key, cookie);
    return [cookie];
  };

  const held = (told: ReadonlyArray<CookieTold>, more = 0): ReadonlyArray<CookieTold> => {
    if (told.length === 0 || room.take(sizeOf(told) + more)) return told;
    dropped += 1;
    return [];
  };

  const requested = (event: Event) => {
    const sent = Option.getOrUndefined(Requested(event.params));
    if (sent === undefined) return;
    const { steps } = chainOf(event, sent.requestId);
    const before = steps.at(-1);
    if (before !== undefined && sent.redirectResponse !== undefined) before.isTold = sent.redirectHasExtraInfo !== false;
    steps.push({ isTold: true });
  };

  const responded = (event: Event) => {
    const seen = Option.getOrUndefined(Responded(event.params));
    const step = seen === undefined ? undefined : chainOf(event, seen.requestId).steps.at(-1);
    if (step !== undefined) step.isTold = seen?.hasExtraInfo !== false;
  };

  const asked = (event: Event, now: number) => {
    const sent = Option.getOrUndefined(Sent(event.params));
    if (sent === undefined) return;
    const told = (sent.associatedCookies ?? [])
      .filter(({ blockedReasons }) => blockedReasons.some((reason) => !elsewhere.has(reason)))
      .map(({ cookie: { expires = -1, ...cookie }, blockedReasons }): CookieTold => ({ at: now, change: "withheld", ...cookie, ...(expires < 0 ? {} : { expires: expires * 1000 }), reasons: blockedReasons }))
      .filter((one) => !withheld.has(sameness(one)));
    const kept = held(told, told.length * samenessSize);
    for (const one of kept) withheld.add(sameness(one));
    const chain = chainOf(event, sent.requestId);
    chain.asked.push(kept);
    chain.sent.push((sent.associatedCookies ?? []).flatMap(({ cookie, blockedReasons }) => (noted(cookie) && blockedReasons.length === 0 ? shared(cookie) : [])));
  };

  const answered = (event: Event, now: number) => {
    const reply = Option.getOrUndefined(Received(event.params));
    if (reply === undefined) return;
    const refused = (reply.blockedCookies ?? []).map(({ cookieLine, blockedReasons }) => ({ line: written(cookieLine).trim(), reasons: blockedReasons }));
    const taken = linesIn(reply.headers).filter((line) => !refused.some((one) => one.line === line));
    const server = serverTimeOf(reply.headers) ?? now;
    const told = [
      ...taken.map((line): CookieTold => {
        const { isOver, cookie } = readLine(line, now, server);
        return { at: now, change: isOver ? "deleted" : "set", ...cookie, reasons: [] };
      }),
      ...refused.map(({ line, reasons }): CookieTold => ({ at: now, change: "refused", ...readLine(line, now, server).cookie, reasons })),
    ];
    told.forEach(noted);
    chainOf(event, reply.requestId).answered.push(held(told));
  };

  const see = (event: Event, now: number) => {
    if (isStopped) return undefined;
    switch (event.method) {
      case "Network.requestWillBeSent":
        return requested(event);
      case "Network.responseReceived":
        return responded(event);
      case "Network.requestWillBeSentExtraInfo":
        return asked(event, now);
      case "Network.responseReceivedExtraInfo":
        return answered(event, now);
      default:
        return undefined;
    }
  };

  const toldIn = ({ steps }: Chain) => steps.flatMap(({ isTold }, occurrence) => (isTold ? [occurrence] : []));

  const cookiesIn = (chain: Chain): ReadonlyArray<CookieSeen> => {
    const { session, request } = chain;
    const told = toldIn(chain);
    return [chain.asked, chain.answered].flatMap((messages) =>
      messages.flatMap((found, index) => {
        const occurrence = told[index];
        return found.map((one): CookieSeen => ({ asking: occurrence === undefined ? undefined : { session, request, occurrence }, ...one }));
      }),
    );
  };

  return {
    see,
    list: () => [...chains.values()].flatMap(cookiesIn),
    sentWith: ({ session, request, occurrence }) => {
      const chain = chains.get(`${session}/${request}`);
      return (isWhole ? chain?.sent[toldIn(chain).indexOf(occurrence)] : undefined) ?? [];
    },
    values: () => (isWhole ? values : undefined),
    dropped: () => dropped,
    stop: () => {
      isStopped = true;
      chains.clear();
      withheld.clear();
      learnt.clear();
      jar.clear();
      values.clear();
    },
  };
};
