import { Clock, Deferred, Duration, Effect, Option } from "effect";
import { entries, type Entry, type Kind } from "./entries.ts";
import { talks } from "./talks.ts";

export const sessionCookie = "sid";

export const accounts = { a: "Ada", b: "Ben", c: "Cy" } as const;

export type AccountId = keyof typeof accounts;

export const otherAccount = (account: AccountId): AccountId => (account === "a" ? "b" : "a");

export const pageSizes: Readonly<Record<AccountId, number>> = { a: 2, b: 2, c: 15 };

const conversationCounts: Readonly<Record<AccountId, number>> = { a: 5, b: 3, c: 16 };

const legacyIds: Readonly<Partial<Record<AccountId, Readonly<Record<string, string>>>>> = { a: { "c-4": "old-4" } };

export const writeRetryAfter = 2;

const peers = ["Pat", "Lee", "Kim", "Max", "Sam", "Ari", "Jo", "Noa", "Rae", "Tal", "Uma", "Vic", "Wes", "Xen", "Yui", "Zed"] as const;

export type WriteOperation = "send" | "transport";

export type HeldOperation = WriteOperation | "compose" | "held" | "alternate" | "status";

export const counters = ["counter-one", "counter-two"] as const;

export type Counter = (typeof counters)[number] | "saved" | "noted" | "pressed";

export type Operation = WriteOperation | "page" | "session" | "conversations" | "conversation" | "search" | "messages" | "compose" | "receipt" | "limited" | "redirect" | "probe" | "alternate" | "worker" | "stream" | "held" | "download" | "status" | "stations" | "seen" | "typing" | "batch" | "large" | "controls" | "stalled" | "events" | "socket" | "gateway" | Counter;

export type StreamEnds = { readonly cancelled: number; readonly completed: number };

export type Side = "before" | "after";

export type OriginName = "origin" | "transport";

export type ArrivedAt = OriginName | "second";

export interface Logged {
  readonly at: ArrivedAt;
  readonly time: number;
  readonly method: string;
  readonly path: string;
  readonly query: string;
  readonly status: number | undefined;
  readonly kind: string | undefined;
  readonly mode: string | undefined;
  readonly session: number | undefined;
}

export interface Arrival extends Pick<Logged, "at" | "method" | "path" | "query" | "mode" | "time"> {
  readonly destination: string | undefined;
}

export interface Asked {
  readonly method: string;
  readonly url: URL;
  readonly headers: Readonly<Record<string, string | readonly string[] | undefined>>;
  readonly session: string | undefined;
}

export type LimitForm = "retry-after" | "bare" | "text";

type Limit = { readonly form: LimitForm; readonly lasting: number; until: number | undefined };

export type Reply =
  | "receipt"
  | "accepted"
  | "bare-error"
  | "refusal"
  | "partial"
  | "duplicate"
  | "other-account"
  | "rate-limited"
  | "rate-limited-foreign-token"
  | "rate-limited-tokenless"
  | "rate-limited-bare";

export type Counts = {
  readonly requests: number;
  readonly effects: number;
  readonly misdirected: number;
};

export type Author = { readonly id: string; readonly name: string | null };

export type Message = { readonly id: string; readonly text: string; readonly sentAt: string; readonly author?: Author; readonly direction: "out" | "in" | null };

export type Said = { readonly direction: "in" | "out"; readonly text: string; readonly sentAt: string };

export type Conversation = { readonly id: string; readonly owner: AccountId; readonly peer: string; readonly title: string; readonly legacyId: string | undefined; readonly messages: Message[] };

export type Receipt = { readonly account: AccountId; readonly conversationId: string; readonly messageId: string; readonly token: string };

type ReceiptReply = "receipt" | "accepted" | "bare-error" | "partial" | "other-account" | "duplicate";

export type Outcome = { readonly reply: ReceiptReply; readonly token: string; readonly receipt: Receipt } | { readonly reply: Exclude<Reply, ReceiptReply>; readonly token: string };

export interface Sent {
  readonly account: AccountId;
  readonly conversation: string;
  readonly peer: string;
  readonly text: string;
  readonly token: string;
}

export type Session = { readonly account: AccountId; readonly csrf: string };

export type TokenCheck = "valid" | "used" | "invalid";

export interface Hold {
  readonly reached: Effect.Effect<void>;
  readonly release: Effect.Effect<void>;
}

const zero: Counts = { requests: 0, effects: 0, misdirected: 0 };

const applying: ReadonlySet<Reply> = new Set(["receipt", "accepted", "bare-error", "partial", "other-account"]);

export const applies = (reply: Reply) => applying.has(reply);

const isReceiptReply = (reply: Reply): reply is ReceiptReply => applies(reply) || reply === "duplicate";

const keyOf = (owner: AccountId, id: string) => `${owner}/${id}`;

type IdOf = (plain: string) => string;

const seededMessages = (idOf: IdOf, owner: AccountId, id: string, index: number): Message[] => {
  const peer: Author = { id: idOf(`p-${index}`), name: peers[(index - 1) % peers.length] ?? "Pat" };
  const self: Author = { id: idOf(owner), name: accounts[owner] };
  const sentAt = (minute: number) => `2026-01-${String(index).padStart(2, "0")}T10:0${minute}:00.000Z`;
  const anonymous = index === 3;
  return [
    { id: `${id}-m1`, text: "Message 1", sentAt: sentAt(1), author: peer, direction: "in" },
    { id: `${id}-m2`, text: "Message 2", sentAt: sentAt(2), ...(anonymous ? {} : { author: self }), direction: "out" },
    { id: `${id}-m3`, text: "Message 3", sentAt: sentAt(3), ...(anonymous ? {} : { author: { id: peer.id, name: null } }), direction: anonymous ? null : "in" },
  ];
};

const copied = (): Record<Kind, Record<string, Entry>> => ({ people: { ...entries.people }, companies: { ...entries.companies }, jobs: { ...entries.jobs } });

const seed = (idOf: IdOf, owners: readonly AccountId[]) =>
  new Map(
    owners.flatMap((owner) =>
      Array.from({ length: conversationCounts[owner] }, (_, position): [string, Conversation] => {
        const index = position + 1;
        const plain = `c-${index}`;
        const id = idOf(plain);
        const legacyId = legacyIds[owner]?.[plain];
        const peer = peers[position % peers.length] ?? "Pat";
        return [keyOf(owner, id), { id, owner, peer, title: `${peer} and ${accounts[owner]}`, legacyId: legacyId === undefined ? undefined : idOf(legacyId), messages: seededMessages(idOf, owner, id, index) }];
      }),
    ),
  );

export const makeStateWith = (idOf: IdOf, isBoard = false) => Effect.sync(() => {
  const known = copied();
  const sent: Sent[] = [];
  const conversations = seed(idOf, isBoard ? ["b", "c"] : ["a", "b", "c"]);
  const saved: Readonly<Record<AccountId, Set<string>>> = { a: new Set(["4100000001", "4100000002"]), b: new Set(["4100000003"]), c: new Set() };
  const sessions = new Map<string, Session>();
  const sessionNumbers = new Map<string, number>();
  const counts = new Map<Operation, Counts>();
  const served = new Map<`${OriginName}:${Operation}`, number>();
  const holds = new Map<`${HeldOperation}:${Side}`, { readonly reached: Deferred.Deferred<void>; readonly release: Deferred.Deferred<void> }>();
  const stalls = new Map<string, { readonly reached: Deferred.Deferred<void>; readonly release: Deferred.Deferred<void> }>();
  const scripted = new Map<WriteOperation, Reply[]>();
  const receipts = new Map<string, Receipt>();
  const tokens = new Map<string, { readonly account: AccountId; readonly conversationId: string; readonly spent: boolean }>();
  const connections = new WeakSet<object>();
  const armed: { misdirections: number; drops: Array<(session: string | undefined) => void>; repeatsAfter: string | undefined; limit: Limit | undefined; slowness: Duration.Input } = { misdirections: 0, drops: [], repeatsAfter: undefined, limit: undefined, slowness: 0 };
  const log: Logged[] = [];
  let clearedArrivals = 0;
  const streamEnds = { cancelled: 0, completed: 0 };

  const atSecondOrigin = () => log.filter(({ at }) => at === "second");

  const bump = (operation: Operation, field: keyof Counts) => {
    const current = counts.get(operation) ?? zero;
    counts.set(operation, { ...current, [field]: current[field] + 1 });
  };

  const pass = (operation: HeldOperation, side: Side) =>
    Effect.suspend(() => {
      const hold = holds.get(`${operation}:${side}`);
      if (hold === undefined) return Effect.void;
      holds.delete(`${operation}:${side}`);
      return Deferred.succeed(hold.reached, undefined).pipe(Effect.andThen(Deferred.await(hold.release)));
    });

  const stalled = (name: string) => {
    const known = stalls.get(name) ?? { reached: Deferred.makeUnsafe<void>(), release: Deferred.makeUnsafe<void>() };
    stalls.set(name, known);
    return known;
  };

  const latest = (conversation: Conversation, token: string): Receipt => ({ account: conversation.owner, conversationId: conversation.id, messageId: conversation.messages.at(-1)?.id ?? "", token });

  const apply = (operation: WriteOperation, account: AccountId, conversation: Conversation, text: string, token: string): Receipt => {
    bump(operation, "effects");
    const message: Message = { id: `${conversation.id}-m${conversation.messages.length + 1}`, text, sentAt: new Date().toISOString(), author: { id: idOf(account), name: accounts[account] }, direction: "out" };
    conversation.messages.push(message);
    conversations.set(keyOf(account, conversation.id), conversation);
    sent.push({ account, conversation: conversation.id, peer: conversation.peer, text, token });
    const receipt: Receipt = { account, conversationId: conversation.id, messageId: message.id, token };
    receipts.set(keyOf(account, message.id), receipt);
    return receipt;
  };

  const choose = (operation: WriteOperation, account: AccountId, conversation: Conversation, text: string, token: string): Outcome => {
    const reply = scripted.get(operation)?.shift() ?? "receipt";
    if (!isReceiptReply(reply)) return { reply, token };
    return { reply, token, receipt: reply === "duplicate" ? latest(conversation, token) : apply(operation, account, conversation, text, token) };
  };

  const emptyWith = (owner: AccountId, peer: string, id: string): Conversation => ({ id, owner, peer, title: `${peer} and ${accounts[owner]}`, legacyId: undefined, messages: [] });

  const converse = (owner: AccountId, peer: string, said: readonly Said[]) => {
    const index = [...conversations.values()].filter((conversation) => conversation.owner === owner).length + 1;
    const id = idOf(`c-${index}`);
    const authors = { in: { id: idOf(`p-${index}`), name: peer }, out: { id: idOf(owner), name: accounts[owner] } };
    const messages = said.map(({ direction, text, sentAt }, position): Message => ({ id: `${id}-m${position + 1}`, text, sentAt, author: authors[direction], direction }));
    conversations.set(keyOf(owner, id), { ...emptyWith(owner, peer, id), messages });
  };

  if (isBoard) for (const [peer, messages] of talks) converse("a", peer, messages);

  return {
    entries: known,
    saved,
    idOf: (account: AccountId) => idOf(account),
    converse,
    sent: Effect.sync((): readonly Sent[] => [...sent]),
    conversationWith: (account: AccountId, person: string) =>
      Effect.sync(() => {
        const name = Object.hasOwn(known.people, person) ? known.people[person]?.name : undefined;
        if (name === undefined) return Option.none<Conversation>();
        return Option.some([...conversations.values()].find(({ owner, peer }) => owner === account && peer === name) ?? emptyWith(account, name, idOf(`c-${person}`)));
      }),
    count: (operation: Operation) => Effect.sync(() => counts.get(operation) ?? zero),
    log: (at: ArrivedAt, { method, url, headers, session }: Asked) =>
      Effect.sync(() => {
        const number = session !== undefined && sessions.has(session) ? sessionNumbers.get(session) : undefined;
        const place = log.push({ at, time: Date.now(), method, path: url.pathname, query: url.search, status: undefined, kind: headers["sec-fetch-dest"]?.toString(), mode: headers["sec-fetch-mode"]?.toString(), session: number }) - 1;
        return (status: number) =>
          Effect.sync(() => {
            const logged = log[place];
            if (logged !== undefined) log[place] = { ...logged, status };
          });
      }),
    requests: Effect.sync((): readonly Logged[] => [...log]),
    secondOriginRequests: Effect.sync(() => atSecondOrigin().length),
    requestsAt: (server: OriginName, operation: Operation) => Effect.sync(() => served.get(`${server}:${operation}`) ?? 0),
    request: (operation: Operation, server: OriginName = "origin") =>
      Effect.sync(() => {
        bump(operation, "requests");
        served.set(`${server}:${operation}`, (served.get(`${server}:${operation}`) ?? 0) + 1);
      }),
    secondOriginPaths: Effect.sync((): readonly string[] => atSecondOrigin().map(({ path }) => path)),
    arrivals: Effect.sync((): readonly Arrival[] =>
      log.slice(clearedArrivals).flatMap(({ at, time, method, path, query, kind, mode }) => (/^\/(?:reading|applying|changing)\//u.test(path) ? [{ at, method, path, query, destination: kind, mode, time }] : [])),
    ),
    clearArrivals: Effect.sync(() => {
      clearedArrivals = log.length;
    }),
    pass,
    raise: (counter: Counter) =>
      Effect.sync(() => {
        bump(counter, "requests");
        bump(counter, "effects");
        return (counts.get(counter) ?? zero).effects;
      }),
    streamEnds: Effect.sync((): StreamEnds => ({ ...streamEnds })),
    streamEnded: (end: keyof StreamEnds) =>
      Effect.sync(() => {
        streamEnds[end] += 1;
      }),
    signIn: (account: AccountId) =>
      Effect.sync(() => {
        const id = crypto.randomUUID();
        const session: Session = { account, csrf: crypto.randomUUID() };
        sessions.set(id, session);
        sessionNumbers.set(id, sessionNumbers.size + 1);
        return { id, session };
      }),
    signOut: (id: string | undefined) =>
      Effect.sync(() => {
        if (id !== undefined) sessions.delete(id);
      }),
    endSessions: (account: AccountId) =>
      Effect.sync(() => {
        for (const [id, session] of sessions) if (session.account === account) sessions.delete(id);
      }),
    session: (id: string | undefined) => Effect.sync(() => Option.fromNullishOr(id === undefined ? undefined : sessions.get(id))),
    move: (id: string | undefined, account: AccountId) =>
      Effect.sync(() => {
        const session = id === undefined ? undefined : sessions.get(id);
        if (id !== undefined && session !== undefined) sessions.set(id, { ...session, account });
      }),
    rotate: (id: string) =>
      Effect.sync(() => {
        const session = sessions.get(id);
        if (session === undefined) return undefined;
        const rotated: Session = { ...session, csrf: crypto.randomUUID() };
        sessions.set(id, rotated);
        return rotated.csrf;
      }),
    conversations: (account: AccountId) => Effect.sync(() => [...conversations.values()].filter((conversation) => conversation.owner === account)),
    conversation: (account: AccountId, id: string) =>
      Effect.sync(() => Option.fromNullishOr(conversations.get(keyOf(account, id)) ?? [...conversations.values()].find((conversation) => conversation.owner === account && conversation.legacyId === id))),
    search: (account: AccountId, peer: string) =>
      Effect.sync(() => Option.fromNullishOr([...conversations.values()].find((conversation) => conversation.owner === account && conversation.peer.toLowerCase() === peer.toLowerCase()))),
    receipt: (account: AccountId, id: string) => Effect.sync(() => Option.fromNullishOr(receipts.get(keyOf(account, id)))),
    messages: (account: AccountId, conversationId: string) => Effect.sync((): readonly Message[] => [...(conversations.get(keyOf(account, conversationId))?.messages ?? [])]),
    issueToken: (account: AccountId, conversationId: string) =>
      Effect.sync(() => {
        const token = crypto.randomUUID();
        tokens.set(token, { account, conversationId, spent: false });
        return token;
      }),
    spendToken: (account: AccountId, conversationId: string, token: string) =>
      Effect.sync((): TokenCheck => {
        const bound = tokens.get(token);
        if (bound === undefined || bound.account !== account || bound.conversationId !== conversationId) return "invalid";
        if (bound.spent) return "used";
        tokens.set(token, { ...bound, spent: true });
        return "valid";
      }),
    write: (operation: WriteOperation, account: AccountId, conversation: Conversation, text: string, token: string) =>
      pass(operation, "before").pipe(
        Effect.andThen(Effect.sync(() => choose(operation, account, conversation, text, token))),
        Effect.tap(() => pass(operation, "after")),
      ),
    hold: (operation: HeldOperation, side: Side) =>
      Effect.gen(function* () {
        const reached = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        holds.set(`${operation}:${side}`, { reached, release });
        const hold: Hold = { reached: Deferred.await(reached), release: Effect.asVoid(Deferred.succeed(release, undefined)) };
        return hold;
      }),
    stall: (name: string) => Effect.sync((): Hold => ({ reached: Deferred.await(stalled(name).reached), release: Effect.asVoid(Deferred.succeed(stalled(name).release, undefined)) })),
    stalls: (name: string, isOnce = false) =>
      Effect.suspend(() => {
        const held = stalled(name);
        const passed = Effect.sync(() => {
          if (isOnce && stalls.get(name) === held) stalls.delete(name);
        });
        return Deferred.succeed(held.reached, undefined).pipe(Effect.andThen(Deferred.await(held.release)), Effect.andThen(passed));
      }),
    reply: (operation: WriteOperation, replies: readonly Reply[]) =>
      Effect.sync(() => {
        scripted.set(operation, [...(scripted.get(operation) ?? []), ...replies]);
      }),
    connection: (socket: object) =>
      Effect.sync(() => {
        const reused = connections.has(socket);
        connections.add(socket);
        return reused;
      }),
    misdirect: (requests: number) =>
      Effect.sync(() => {
        armed.misdirections = requests;
      }),
    takeMisdirection: (operation: WriteOperation) =>
      Effect.sync(() => {
        if (armed.misdirections === 0) return false;
        armed.misdirections -= 1;
        bump(operation, "misdirected");
        return true;
      }),
    dropReply: Effect.sync(() => {
      armed.drops.push(() => {});
    }),
    dropReplyAndSwitch: (account: AccountId | undefined) =>
      Effect.sync(() => {
        armed.drops.push((id) => {
          if (id === undefined) return;
          if (account === undefined) sessions.delete(id);
          else sessions.set(id, { account, csrf: crypto.randomUUID() });
        });
      }),
    takeDrop: (session: string | undefined) =>
      Effect.sync(() => {
        const drop = armed.drops.shift();
        drop?.(session);
        return drop !== undefined;
      }),
    limitRepeats: (retryAfter: string) =>
      Effect.sync(() => {
        armed.repeatsAfter = retryAfter;
      }),
    repeatsAfter: Effect.sync(() => armed.repeatsAfter),
    slowDown: (by: Duration.Input) =>
      Effect.sync(() => {
        armed.slowness = by;
      }),
    slowly: Effect.suspend(() => Effect.sleep(armed.slowness)),
    limit: (lasting: Duration.Input, form: LimitForm) =>
      Effect.sync(() => {
        armed.limit = { form, lasting: Duration.toMillis(lasting), until: undefined };
      }),
    limited: Effect.map(Clock.currentTimeMillis, (now) => {
      const { limit } = armed;
      if (limit === undefined) return undefined;
      limit.until ??= now + limit.lasting;
      return now < limit.until ? { form: limit.form, seconds: Math.ceil((limit.until - now) / 1000) } : undefined;
    }),
  };
});

export const makeState = makeStateWith((plain) => plain);

export type State = Effect.Success<typeof makeState>;
