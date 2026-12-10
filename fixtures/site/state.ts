import { Deferred, Effect, Option } from "effect";

export const accounts = { a: "Ada", b: "Ben" } as const;

export type AccountId = keyof typeof accounts;

export const otherAccount = (account: AccountId): AccountId => (account === "a" ? "b" : "a");

export type WriteOperation = "send" | "transport";

export type HeldOperation = WriteOperation | "held";

export type Operation = WriteOperation | "page" | "session" | "conversations" | "compose" | "messages" | "receipt" | "limited" | "redirect" | "worker" | "stream" | "held" | "download";

export type StreamEnds = { readonly cancelled: number; readonly completed: number };

export type Side = "before" | "after";

export type Reply = "receipt" | "accepted" | "bare-error" | "refusal" | "partial" | "duplicate" | "other-account";

export type Counts = {
  readonly requests: number;
  readonly effects: number;
  readonly misdirected: number;
};

export type Message = { readonly id: string; readonly author: AccountId | "peer"; readonly text: string };

export type Conversation = { readonly id: string; readonly owner: AccountId; readonly title: string; readonly messages: Message[] };

export type Receipt = { readonly account: AccountId; readonly conversationId: string; readonly messageId: string };

export type Outcome = { readonly reply: "refusal" } | { readonly reply: Exclude<Reply, "refusal">; readonly receipt: Receipt };

export type Session = { readonly account: AccountId; readonly csrf: string };

export interface Hold {
  readonly reached: Effect.Effect<void>;
  readonly release: Effect.Effect<void>;
}

const zero: Counts = { requests: 0, effects: 0, misdirected: 0 };

const conversationCounts: Record<AccountId, number> = { a: 5, b: 3 };

const seed = () =>
  new Map(
    (["a", "b"] as const).flatMap((owner) =>
      Array.from({ length: conversationCounts[owner] }, (_, index): [string, Conversation] => {
        const id = `${owner}-${index + 1}`;
        const messages = [1, 2, 3].map((number): Message => ({ id: `${id}-m${number}`, author: number % 2 === 0 ? owner : "peer", text: `Message ${number}` }));
        return [id, { id, owner, title: `Conversation ${index + 1} of ${accounts[owner]}`, messages }];
      }),
    ),
  );

export const makeState = Effect.sync(() => {
  const conversations = seed();
  const sessions = new Map<string, Session>();
  const counts = new Map<Operation, Counts>();
  const holds = new Map<`${HeldOperation}:${Side}`, { readonly reached: Deferred.Deferred<void>; readonly release: Deferred.Deferred<void> }>();
  const scripted = new Map<WriteOperation, Reply[]>();
  const receipts = new Map<string, Receipt>();
  const connections = new WeakSet<object>();
  const armed = { misdirections: 0, drops: 0, secondOriginRequests: 0 };
  const throttled = new Set<Operation>();
  const secondOriginPaths: string[] = [];
  const streamEnds = { cancelled: 0, completed: 0 };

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

  const latest = (conversation: Conversation): Receipt => {
    const message = conversation.messages.at(-1);
    return { account: conversation.owner, conversationId: conversation.id, messageId: message?.id ?? "" };
  };

  const apply = (operation: WriteOperation, account: AccountId, conversation: Conversation, text: string): Receipt => {
    bump(operation, "effects");
    const message: Message = { id: `${conversation.id}-m${conversation.messages.length + 1}`, author: account, text };
    conversation.messages.push(message);
    const receipt: Receipt = { account, conversationId: conversation.id, messageId: message.id };
    receipts.set(message.id, receipt);
    return receipt;
  };

  const choose = (operation: WriteOperation, account: AccountId, conversation: Conversation, text: string): Outcome => {
    const reply = scripted.get(operation)?.shift() ?? "receipt";
    if (reply === "refusal") return { reply };
    if (reply === "duplicate") return { reply, receipt: latest(conversation) };
    return { reply, receipt: apply(operation, account, conversation, text) };
  };

  return {
    count: (operation: Operation) => Effect.sync(() => counts.get(operation) ?? zero),
    secondOriginRequests: Effect.sync(() => armed.secondOriginRequests),
    request: (operation: Operation) => Effect.sync(() => bump(operation, "requests")),
    secondOriginPaths: Effect.sync((): readonly string[] => [...secondOriginPaths]),
    secondOriginRequest: (path: string) =>
      Effect.sync(() => {
        armed.secondOriginRequests += 1;
        secondOriginPaths.push(path);
      }),
    pass,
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
        return { id, session };
      }),
    signOut: (id: string | undefined) =>
      Effect.sync(() => {
        if (id !== undefined) sessions.delete(id);
      }),
    session: (id: string | undefined) => Effect.sync(() => Option.fromNullishOr(id === undefined ? undefined : sessions.get(id))),
    conversations: (account: AccountId) => Effect.sync(() => [...conversations.values()].filter((conversation) => conversation.owner === account)),
    conversation: (account: AccountId, id: string) =>
      Effect.sync(() => Option.filter(Option.fromNullishOr(conversations.get(id)), (conversation) => conversation.owner === account)),
    receipt: (account: AccountId, id: string) => Effect.sync(() => Option.filter(Option.fromNullishOr(receipts.get(id)), (receipt) => receipt.account === account)),
    messages: (conversationId: string) => Effect.sync((): readonly Message[] => [...(conversations.get(conversationId)?.messages ?? [])]),
    write: (operation: WriteOperation, account: AccountId, conversation: Conversation, text: string) =>
      pass(operation, "before").pipe(
        Effect.andThen(Effect.sync(() => choose(operation, account, conversation, text))),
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
    throttle: (operation: Operation) =>
      Effect.sync(() => {
        throttled.add(operation);
      }),
    takeThrottle: (operation: Operation) => Effect.sync(() => throttled.delete(operation)),
    dropReply: Effect.sync(() => {
      armed.drops += 1;
    }),
    takeDrop: Effect.sync(() => {
      if (armed.drops === 0) return false;
      armed.drops -= 1;
      return true;
    }),
  };
});

export type State = Effect.Success<typeof makeState>;
