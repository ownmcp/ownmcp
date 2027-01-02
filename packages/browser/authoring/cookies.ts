import { createHash } from "node:crypto";
import { Option, Schema } from "effect";
import type { Event } from "../supervisor.ts";
import { usedFrom } from "./compared.ts";
import { type CookieStore, makeCookieStore, type StoreChange } from "./cookie-store.ts";
import { expiryOf, serverTimeOf } from "./expiry.ts";
import { type CookieSent, formsOf } from "./header-values.ts";
import { HeaderFields } from "./headers.ts";
import { issuing } from "./names.ts";
import type { Room } from "./room.ts";

export type CookieChange = "set" | "deleted" | "refused" | "withheld";

export type CookieChanger = "reply" | "browser" | "expiry" | "unheard";

export interface Asking {
  readonly session: string;
  readonly request: string;
  readonly occurrence: number;
}

export interface CookieTold {
  readonly at: number;
  readonly by: CookieChanger;
  readonly change: CookieChange;
  readonly name: string;
  readonly value: string;
  readonly domain?: string;
  readonly path?: string;
  readonly expires?: number;
  readonly httpOnly: boolean;
  readonly reasons: ReadonlyArray<string>;
}

export interface CookieSeen extends CookieTold {
  readonly asking: Asking | undefined;
}

export interface Cookies {
  readonly see: (event: Event, now: number) => void;
  readonly visits: (address: string) => void;
  readonly opens: (window: string) => void;
  readonly closes: (window: string, now: number) => void;
  readonly look: CookieStore["look"];
  readonly isRead: () => boolean;
  readonly misses: () => void;
  readonly isCompared: () => boolean;
  readonly list: () => ReadonlyArray<CookieSeen>;
  readonly sentWith: (asking: Asking) => ReadonlyArray<CookieSent> | undefined;
  readonly values: () => ReadonlySet<string> | undefined;
  readonly guarded: () => ReadonlyArray<string> | undefined;
  readonly dropped: () => number;
  readonly stop: () => void;
}

const Requested = Schema.decodeUnknownOption(Schema.Struct({ requestId: Schema.String, request: Schema.Struct({ url: Schema.String, isSameSite: Schema.optionalKey(Schema.Boolean) }), wallTime: Schema.optionalKey(Schema.Number), redirectResponse: Schema.optionalKey(Schema.Unknown), redirectHasExtraInfo: Schema.optionalKey(Schema.Boolean) }));
const Navigated = Schema.decodeUnknownOption(Schema.Struct({ frame: Schema.Struct({ url: Schema.String, parentId: Schema.optionalKey(Schema.String) }) }));
const Responded = Schema.decodeUnknownOption(Schema.Struct({ requestId: Schema.String, hasExtraInfo: Schema.optionalKey(Schema.Boolean) }));
const Reasons = Schema.Array(Schema.String);
const Received = Schema.decodeUnknownOption(
  Schema.Struct({ requestId: Schema.String, headers: HeaderFields, blockedCookies: Schema.optionalKey(Schema.Array(Schema.Struct({ cookieLine: Schema.String, blockedReasons: Reasons }))) }),
);
const Stored = Schema.Struct({ name: Schema.String, value: Schema.String, domain: Schema.optionalKey(Schema.String), path: Schema.optionalKey(Schema.String), expires: Schema.optionalKey(Schema.Number), httpOnly: Schema.optionalKey(Schema.Boolean) });
const Sent = Schema.decodeUnknownOption(Schema.Struct({ requestId: Schema.String, associatedCookies: Schema.optionalKey(Schema.Array(Schema.Struct({ cookie: Stored, blockedReasons: Reasons }))) }));

interface Step {
  readonly host: string | undefined;
  readonly folder: string | undefined;
  readonly began: number | undefined;
  isTold: boolean;
}

interface Placed extends CookieSeen {
  readonly host: string | undefined;
  readonly began: number | undefined;
}

interface Chain {
  readonly session: string;
  readonly request: string;
  isLate: boolean;
  readonly steps: Array<Step>;
  readonly asked: Array<ReadonlyArray<CookieTold>>;
  readonly sent: Array<ReadonlyArray<CookieSent>>;
  readonly answered: Array<ReadonlyArray<CookieTold>>;
  readonly cleared: Array<number | undefined>;
}

const sameMoment = 1500;

const sameLook = 500;

const sameEnd = 5_000;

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
  return { isOver, cookie: { name, value, ...(domain === undefined ? {} : { domain }), ...(path === undefined ? {} : { path }), ...(expires === undefined || isOver ? {} : { expires }), httpOnly: attributes.has("httponly") } };
};

const written = (bytes: string) => {
  const text = /^[\0-\u00ff]*$/u.test(bytes) ? Buffer.from(bytes, "latin1").toString() : bytes;
  return text.includes("\ufffd") ? bytes : text;
};

const clears = (headers: Readonly<Record<string, string>>) => Object.entries(headers).some(([name, value]) => name.toLowerCase() === "clear-site-data" && /"(?:cookies|\*)"/u.test(value));

const hostOf = (address: string) => (URL.canParse(address) ? new URL(address).hostname : undefined);

const folderOf = (address: string) => {
  const { protocol, pathname } = URL.parse(address) ?? { protocol: "", pathname: "" };
  return /^https?:$/u.test(protocol) ? pathname.slice(0, Math.max(pathname.lastIndexOf("/"), 1)) : undefined;
};

const bareDomain = (domain: string) => domain.replace(/^\./u, "").toLowerCase();

const isSentTo = (domain: string, host: string) => host === bareDomain(domain) || (domain.startsWith(".") && host.endsWith(`.${bareDomain(domain)}`));

const websiteOf = (host: string) => (/(?:^|\.)\d+$|:/u.test(host) ? host : host.split(".").slice(-2).join("."));

const isOneWebsite = (one: string, other: string) => websiteOf(bareDomain(one)) === websiteOf(bareDomain(other));

const isAround = (at: number, { from, at: until }: Pick<StoreChange, "from" | "at">, within = sameMoment) => at >= from - within && at <= until + within;

const isCause = ({ at, began }: Pick<Placed, "at" | "began">, change: Pick<StoreChange, "from" | "at">) => isAround(at, change) && (began === undefined || began <= change.at);

const isSameEnd = (told: number | undefined, found: number | undefined) => (told === undefined || found === undefined ? told === found : Math.abs(told - found) <= sameEnd);

const explains = (told: Placed, change: StoreChange) =>
  told.by === "reply" &&
  told.change === change.change &&
  told.name === change.name &&
  (told.change === "deleted" || (told.value === change.value && isSameEnd(told.expires, change.expires))) &&
  (told.domain === undefined || told.domain === "" ? told.host === undefined || told.host === change.domain : bareDomain(told.domain) === bareDomain(change.domain)) &&
  (told.path?.startsWith("/") !== true || told.path === change.path) &&
  isCause(told, change);

const distance = (at: number, { from, at: until }: StoreChange) => Math.max(from - at, at - until, 0);

const explainedBy = (told: Placed, changes: ReadonlyArray<StoreChange>) => {
  const fitting = changes.filter((change) => explains(told, change));
  const nearest = Math.min(...fitting.map((change) => distance(told.at, change)));
  const first = fitting.find((change) => distance(told.at, change) === nearest);
  return fitting.filter((change) => change === first || change.isRenewal);
};

const linesIn = (headers: Readonly<Record<string, string>>) =>
  Object.entries(headers)
    .filter(([name]) => name.toLowerCase() === "set-cookie")
    .flatMap(([, lines]) => lines.split(/[\r\n]+/u))
    .map((line) => written(line).trim())
    .filter((line) => line !== "");

const withOneRenewal = (changes: ReadonlyArray<StoreChange>): ReadonlyArray<StoreChange> => {
  const kept: Array<StoreChange> = [];
  const renewed = new Map<string, number>();
  for (const change of changes) {
    const at = renewed.get(change.place);
    const before = kept[at ?? -1];
    if (change.isRenewal && at !== undefined && before !== undefined) {
      const { expires: _, ...rest } = before;
      kept[at] = { ...rest, ...(change.expires === undefined ? {} : { expires: change.expires }) };
      continue;
    }
    if (change.isRenewal) renewed.set(change.place, kept.length);
    else renewed.delete(change.place);
    kept.push(change);
  }
  return kept;
};

const sizeOf = (told: ReadonlyArray<CookieTold>) => told.reduce((sum, one) => sum + JSON.stringify(one).length, 0);

const sameness = ({ name, value, domain, path, reasons }: CookieTold) => createHash("sha256").update(JSON.stringify([name, value, domain, path, reasons])).digest("base64");

const samenessSize = 44;

export const makeCookies = (room: Room, page: string, learn: (name: string, value: string) => void): Cookies => {
  const chains = new Map<string, Chain>();
  const withheld = new Set<string>();
  const learnt = new Map<string, boolean>();
  const jar = new Map<string, CookieSent>();
  const values = new Set<string>();
  const guarded = new Set<string>();
  const hosts = new Set<string>();
  const windows = new Set<string>();
  const closings: Array<number> = [];
  let [dropped, isStopped, isWhole, isGuardWhole, isHeard] = [0, false, true, true, true];

  const chainOf = (event: Event, request: string) => {
    const session = event.sessionId ?? "";
    const key = `${session}/${request}`;
    const chain = chains.get(key) ?? { session, request, isLate: false, steps: [], asked: [], sent: [], answered: [], cleared: [] };
    chains.set(key, chain);
    return chain;
  };

  const noted = ({ name, value, httpOnly = false }: CookieSent & { readonly httpOnly?: boolean }) => {
    const isNamed = issuing.test(name);
    const before = learnt.get(value);
    if (before !== true && before !== isNamed) {
      learn(name, value);
      const forms = before === undefined ? formsOf(value) : [];
      if (!room.take(forms.reduce((size, form) => size + form.length, 0))) isWhole = false;
      else {
        learnt.set(value, isNamed);
        for (const form of forms) values.add(form);
      }
    }
    if (httpOnly && value.length >= usedFrom) {
      if (learnt.has(value)) guarded.add(value);
      else isGuardWhole = false;
    }
    return learnt.has(value);
  };

  const store = makeCookieStore(room, noted);

  const visits = (address: string) => {
    const host = hostOf(address);
    if (host !== undefined && host !== "") hosts.add(host);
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
    const chain = chainOf(event, sent.requestId);
    const { steps } = chain;
    const before = steps.at(-1);
    if (before === undefined) chain.isLate = sent.redirectResponse !== undefined;
    if (before !== undefined && sent.redirectResponse !== undefined) before.isTold = sent.redirectHasExtraInfo !== false;
    if (sent.request.isSameSite === true && event.sessionId === page) visits(sent.request.url);
    const folder = folderOf(sent.request.url);
    const isKept = folder === undefined || room.take(folder.length);
    if (!isKept) isWhole = false;
    steps.push({ host: hostOf(sent.request.url), folder: isKept ? folder : undefined, began: sent.wallTime === undefined ? undefined : sent.wallTime * 1000, isTold: true });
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
      .map(({ cookie: { expires = -1, httpOnly = false, ...cookie }, blockedReasons }): CookieTold => ({ at: now, by: "browser", change: "withheld", ...cookie, httpOnly, ...(expires < 0 ? {} : { expires: expires * 1000 }), reasons: blockedReasons }))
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
        return { at: now, by: "reply", change: isOver ? "deleted" : "set", ...cookie, reasons: [] };
      }),
      ...refused.map(({ line, reasons }): CookieTold => ({ at: now, by: "browser", change: "refused", ...readLine(line, now, server).cookie, reasons })),
    ];
    told.forEach(noted);
    const chain = chainOf(event, reply.requestId);
    chain.answered.push(held(told));
    chain.cleared.push(clears(reply.headers) ? now : undefined);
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
      case "Page.frameNavigated":
        return event.sessionId === page ? Option.map(Navigated(event.params), ({ frame }) => (frame.parentId === undefined ? visits(frame.url) : undefined)) : undefined;
      default:
        return undefined;
    }
  };

  const toldIn = ({ steps, isLate }: Chain) => isLate ? [] : steps.flatMap(({ isTold }, occurrence) => (isTold ? [occurrence] : []));

  const placesIn = (chain: Chain, messages: ReadonlyArray<unknown>) => {
    const told = toldIn(chain);
    return isHeard || told.length === messages.length ? told : [];
  };

  const cookiesIn = (chain: Chain): ReadonlyArray<Placed> => {
    const { session, request, steps } = chain;
    return [chain.asked, chain.answered].flatMap((messages) => {
      const told = placesIn(chain, messages);
      return messages.flatMap((found, index) => {
        const occurrence = told[index];
        const { host, folder, began } = steps[occurrence ?? -1] ?? {};
        return found.map((one): Placed => ({ asking: occurrence === undefined ? undefined : { session, request, occurrence }, host, began, ...one, ...(folder === undefined || one.path?.startsWith("/") === true ? {} : { path: folder }) }));
      });
    });
  };

  const clearedIn = (chain: Chain) => {
    const { session, request, steps, cleared } = chain;
    const told = toldIn(chain);
    return cleared.flatMap((at, index) => {
      const occurrence = told[index];
      const { host, began } = steps[occurrence ?? -1] ?? {};
      return at === undefined || occurrence === undefined || host === undefined ? [] : [{ at, host, began, asking: { session, request, occurrence } }];
    });
  };

  const isKept = () => isHeard && isWhole && store.isKept() && dropped === 0;

  const list = (): ReadonlyArray<CookieSeen> => {
    const told = [...chains.values()].flatMap(cookiesIn);
    if (!isKept()) return told;
    const cleared = [...chains.values()].flatMap(clearedIn);
    const changes = store.changes();
    const explained = new Set(told.flatMap((one) => explainedBy(one, changes)));
    const unexplained = changes.filter((change) => !explained.has(change) && [...hosts].some((host) => isSentTo(change.domain, host)));
    const found = withOneRenewal(unexplained).map(({ isOfLastWindow, isRenewal: _, place: __, ...change }): CookieSeen => {
      const by = change.change === "deleted" ? cleared.find((one) => isOneWebsite(change.domain, one.host) && isCause(one, change)) : undefined;
      if (by !== undefined) return { ...change, by: "reply", asking: by.asking };
      return { ...change, ...(isOfLastWindow && closings.some((at) => isAround(at, change, sameLook)) ? { by: "browser", reasons: ["LastWindowClosed"] } : {}), asking: undefined };
    });
    return [...told, ...found];
  };

  return {
    see,
    visits,
    opens: (window) => void windows.add(window),
    closes: (window, now) => {
      if (windows.delete(window) && windows.size === 0) closings.push(now);
    },
    look: (answer, now) => void (isStopped || store.look(answer, now)),
    isRead: store.isRead,
    misses: () => {
      isHeard = false;
    },
    isCompared: () => isKept() && !store.hasGap(),
    list,
    sentWith: ({ session, request, occurrence }) => {
      const chain = chains.get(`${session}/${request}`);
      return isWhole && chain !== undefined ? chain.sent[placesIn(chain, chain.sent).indexOf(occurrence)] : undefined;
    },
    values: () => (isWhole ? values : undefined),
    guarded: () => (isGuardWhole ? [...guarded] : undefined),
    dropped: () => dropped,
    stop: () => {
      isStopped = true;
      chains.clear();
      withheld.clear();
      learnt.clear();
      jar.clear();
      values.clear();
      guarded.clear();
      hosts.clear();
      windows.clear();
      closings.length = 0;
      store.stop();
    },
  };
};
