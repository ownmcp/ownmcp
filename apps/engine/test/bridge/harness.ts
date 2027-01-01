import { createHash } from "node:crypto";
import { type Bridge, ChatError, type Host, RequestRefused, type WebSocketOptions } from "@ownmcp.dev/bridge-sdk";
import { allowsStep, LoginAttemptId, OfferedStep, type SignIn, type StepAnswer, StepId, WaitEnded } from "@ownmcp.dev/bridge-sdk/attempt";
import { allowsRequest, type ChatOperation, type SiteAddress } from "@ownmcp.dev/bridge-sdk/capabilities";
import { BridgeEvent, type BridgeFailure, type Change, type Checkpoint, type Connection, ThreadInfo } from "@ownmcp.dev/bridge-sdk/connect";
import { HistoryAnswer, type HistoryRequest } from "@ownmcp.dev/bridge-sdk/history";
import { type Alias, type Binding, type PersonId, ProvenIdentity, RouteId, type ThreadAddress, ThreadId } from "@ownmcp.dev/bridge-sdk/identity";
import { type Download, type DownloadRequest, DownloadStopped, FileStopped, type OutgoingFile } from "@ownmcp.dev/bridge-sdk/media";
import { Mention, Message, validMentions } from "@ownmcp.dev/bridge-sdk/message";
import { type DeleteRequest, type EditRequest, Posted, type PostRequest, WriteOutcome, WriteRequestId } from "@ownmcp.dev/bridge-sdk/post";
import { KeyUnread, type SessionStore, type SessionStoreError, WriterRetired } from "@ownmcp.dev/bridge-sdk/session-store";
import { Deferred, Effect, Exit, Option, Queue, type Redacted, Result, Schema, Scope, Stream } from "effect";

export const interfaceMajor = 1;

const redirectsFollowed = 20;

const redirectStatuses = [301, 302, 303, 307, 308];

const ownedByTheEngine = /^(?:host|content-length|transfer-encoding|connection|upgrade|expect|te|trailer|sec-websocket-.*)$/iu;

const headersOf = (given: ConstructorParameters<typeof Headers>[0], host: string) => {
  const headers = new Headers(given);
  for (const name of [...headers.keys()].filter((name) => ownedByTheEngine.test(name))) headers.delete(name);
  headers.set("host", host);
  return headers;
};

export type Reach = (address: URL) => string;

export interface Traffic {
  readonly refused: ReadonlyArray<string>;
  readonly asked: () => number;
}

const networkOver = ({ capabilities }: Bridge, reach: Reach, site: SiteAddress | undefined) => {
  const refused: Array<string> = [];
  let asked = 0;
  const pass = (method: string, address: string) => {
    if (!allowsRequest(capabilities.requests, { method, address, ...(site === undefined ? {} : { site }) })) {
      const origin = URL.canParse(address) ? new URL(address).origin : "null";
      refused.push(origin);
      throw new RequestRefused({ origin });
    }
    return new URL(address);
  };
  const send = async (request: Request): Promise<Response> => {
    let { method, url: address } = request;
    const given = new Headers(request.headers);
    let body = request.body === null ? undefined : await request.arrayBuffer();
    for (let followed = 0; ; followed += 1) {
      const url = pass(method, address);
      const response = await fetch(reach(url), { method, headers: headersOf(given, url.host), redirect: "manual", signal: request.signal, ...(body === undefined ? {} : { body }) });
      const location = response.headers.get("location");
      if (!redirectStatuses.includes(response.status) || request.redirect === "manual") return response;
      if (request.redirect === "error") throw new TypeError("the answer is a redirect");
      if (location === null) return response;
      const next = new URL(location, url);
      if (next.origin !== url.origin || followed === redirectsFollowed) return response;
      if (response.status === 303 || (method === "POST" && response.status < 303)) [method, body] = ["GET", undefined];
      address = next.href;
    }
  };
  const webSocket = (address: string, { protocols, headers }: WebSocketOptions = {}) => {
    asked += 1;
    const url = pass("GET", address);
    return new WebSocket(reach(url), { headers: Object.fromEntries(headersOf(headers, url.host)), ...(protocols === undefined ? {} : { protocols: [...protocols] }) });
  };
  const traffic: Traffic = { refused, asked: () => asked };
  return {
    traffic,
    fetch: (input: string | URL | Request, { method, headers, body, signal, redirect }: RequestInit = {}) => {
      asked += 1;
      const init = { ...(method === undefined ? {} : { method }), ...(headers === undefined ? {} : { headers }), ...(body === undefined ? {} : { body }), ...(signal === undefined ? {} : { signal }), ...(redirect === undefined ? {} : { redirect }) };
      return send(input instanceof Request ? new Request(input, init) : new Request(String(input), init));
    },
    webSocket,
  };
};

export type Session = Map<string, Uint8Array>;

const storeOver = (session: Session, isRetired: () => boolean): SessionStore => {
  const guarded = <A>(use: () => Effect.Effect<A, SessionStoreError>) => Effect.suspend((): Effect.Effect<A, SessionStoreError> => (isRetired() ? Effect.fail(new WriterRetired()) : use()));
  return {
    get: (key) => guarded(() => Effect.succeed(Option.fromUndefinedOr(session.get(key)))),
    keys: (prefix) => guarded(() => Effect.succeed([...session.keys()].filter((key) => key.startsWith(prefix)))),
    transact: (reads, merge) =>
      guarded(() => {
        const held = () => new Map([...session].filter(([key]) => reads.includes(key)));
        merge(held());
        const { set = new Map<string, Uint8Array>(), remove = [], result } = merge(held());
        const unread = [...set.keys(), ...remove].find((key) => !reads.includes(key));
        if (unread !== undefined) return Effect.fail(new KeyUnread({ key: unread }));
        for (const [key, value] of set) session.set(key, value);
        for (const key of remove) session.delete(key);
        return Effect.succeed(result);
      }),
  };
};

const at = (...parts: ReadonlyArray<string>) => JSON.stringify(parts);

export interface AccountRoute {
  readonly account: string;
  readonly route: string;
}

export interface Known {
  readonly take: (binding: Binding, event: BridgeEvent) => void;
  readonly people: (binding: AccountRoute) => ReadonlyArray<ReadonlyArray<string>>;
  readonly reactions: (binding: AccountRoute) => ReadonlyArray<string>;
  readonly ownChat: (binding: AccountRoute, subject: string) => ReadonlyArray<string> | undefined;
  readonly messages: (binding: AccountRoute) => ReadonlyArray<ReadonlyArray<string>>;
  readonly events: (binding: AccountRoute) => ReadonlyArray<BridgeEvent>;
  readonly isSame: (binding: AccountRoute, kind: Alias["kind"], one: string, other: string) => boolean;
}

interface Held {
  readonly people: Array<Set<string>>;
  readonly threads: Array<Set<string>>;
  readonly reactions: Set<string>;
  readonly messages: Map<string, { readonly thread: string; readonly id: string; readonly occurrences: Set<string> }>;
  readonly sameMessages: Array<Set<string>>;
  readonly events: Array<BridgeEvent>;
}

export const openKnown = (): Known => {
  const accounts = new Map<string, Held>();
  const heldAt = ({ account, route }: AccountRoute) => {
    const key = at(account, route);
    const held: Held = accounts.get(key) ?? { people: [], threads: [], reactions: new Set(), messages: new Map(), sameMessages: [], events: [] };
    accounts.set(key, held);
    return held;
  };
  const join = (groups: Array<Set<string>>, ...ids: ReadonlyArray<string>) => {
    const touched = groups.filter((group) => ids.some((id) => group.has(id)));
    const joined = new Set([...touched.flatMap((group) => [...group]), ...ids]);
    groups.splice(0, groups.length, ...groups.filter((group) => !touched.includes(group)), joined);
  };
  const seen = (binding: Binding, change: Change) => {
    const { people, threads, reactions, messages } = heldAt(binding);
    const person = (id: PersonId | null) => {
      if (id !== null) join(people, id);
    };
    switch (change._tag) {
      case "MessageCreated": {
        const { id, thread } = change.message;
        const key = at(thread.id, id);
        const message = messages.get(key) ?? { thread: thread.id, id, occurrences: new Set() };
        messages.set(key, message);
        if (change.occurrence !== undefined) message.occurrences.add(change.occurrence);
        join(threads, thread.id);
        if (change.message.contentState === "normal") person(change.message.author.id);
        return;
      }
      case "ReactionAdded":
      case "ReactionRemoved":
        person(change.userId);
        reactions.add(change.occurrence ?? `event ${reactions.size + 1}`);
        return;
      case "ThreadUpdated":
        join(threads, change.info.thread.id);
        return;
      case "PersonUpdated":
        person(change.person.id);
        return;
      default:
    }
  };
  const groupsOf = (binding: AccountRoute, kind: Alias["kind"]) => {
    const { people, threads, sameMessages } = heldAt(binding);
    return { person: people, thread: threads, message: sameMessages }[kind];
  };
  const sorted = (groups: ReadonlyArray<ReadonlySet<string>>) => groups.map((group) => [...group].toSorted()).toSorted((a, b) => (a[0] ?? "").localeCompare(b[0] ?? ""));
  return {
    take: (binding, event) => {
      heldAt(binding).events.push(event);
      if (event._tag === "Batch") for (const change of event.changes) seen(binding, change);
      if (event._tag === "AliasFound") join(groupsOf(binding, event.alias.kind), event.alias.from, event.alias.to);
    },
    people: (binding) => sorted(heldAt(binding).people),
    reactions: (binding) => [...heldAt(binding).reactions].toSorted(),
    ownChat: (binding, subject) => sorted(heldAt(binding).threads).find((group) => group.includes(subject)),
    messages: (binding) => {
      const { messages, sameMessages } = heldAt(binding);
      const joined = new Map<string, { readonly ids: Array<string>; readonly occurrences: Array<string> }>();
      for (const { thread, id, occurrences } of messages.values()) {
        const key = at(thread, ...(sameMessages.find((ids) => ids.has(id)) ?? [id]));
        const held = joined.get(key) ?? { ids: [], occurrences: [] };
        joined.set(key, held);
        held.ids.push(id);
        held.occurrences.push(...occurrences);
      }
      return [...joined.values()].map(({ ids, occurrences }) => [...ids, ...occurrences]);
    },
    events: (binding) => heldAt(binding).events,
    isSame: (binding, kind, one, other) => one === other || groupsOf(binding, kind).some((ids) => ids.has(one) && ids.has(other)),
  };
};

const isAway = Schema.is(Schema.Struct({ json: Schema.Struct({ _tag: Schema.Literal("Health"), state: Schema.Literal("disconnected") }) }));

const isAlias = Schema.is(Schema.Struct({ json: Schema.Struct({ _tag: Schema.Literal("AliasFound") }) }));

export const firstOf = ({ events }: Pick<Engine, "events">): Effect.Effect<Observed> => Queue.take(events).pipe(Effect.repeat({ until: (seen) => !isAway(seen) && !isAlias(seen) }));

const hasMentions = Schema.is(Schema.Struct({ text: Schema.String, mentions: Schema.Array(Mention) }));

const brokenMentions = (value: unknown): ReadonlyArray<string> => {
  if (typeof value !== "object" || value === null) return [];
  if (!hasMentions(value)) return Object.values(value).flatMap(brokenMentions);
  const { text, mentions } = value;
  const kept = validMentions(text, mentions);
  return mentions
    .filter((mention) => !kept.includes(mention))
    .map(({ id, start, end }, index, broken) => `the mention of ${id} from ${start} to ${end} ${validMentions(text, broken.slice(index, index + 1)).length === 0 ? "is not whole inside the text" : "overlaps another one"}`);
};

const described = (schema: Schema.Codec<unknown, unknown>, value: unknown): Result.Result<Schema.Json, string> => {
  const codec = Schema.toCodecJson(schema);
  return Schema.encodeUnknownResult(codec)(value).pipe(
    Result.flatMap((json) => Result.map(Schema.decodeUnknownResult(codec)(JSON.parse(JSON.stringify(json)), { onExcessProperty: "error" }), () => json as Schema.Json)),
    Result.mapError(({ message }) => [...brokenMentions(value), message].join("; ")),
  );
};

export type Observed = { readonly json: Schema.Json } | { readonly malformed: string; readonly of: string };

const observed = (schema: Schema.Codec<unknown, unknown>, of: string, value: unknown): Observed => Result.match(described(schema, value), { onSuccess: (json) => ({ json }), onFailure: (malformed) => ({ malformed, of }) });

export type Refused = { readonly refused: string; readonly detail?: string };

export type Answered = Observed | Refused;

const refusalOf = (error: unknown): Refused => {
  if (error instanceof DownloadStopped) return { refused: error._tag, detail: error.reason };
  if (ChatError.isChatError(error)) {
    const { reason } = error;
    return { refused: reason._tag, ...("detail" in reason && reason.detail !== undefined ? { detail: reason.detail } : {}) };
  }
  return { refused: typeof error === "object" && error !== null && "_tag" in error ? String(error._tag) : String(error) };
};

export const digestOf = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

export interface HeldPart {
  readonly bytes: Uint8Array;
  readonly version: string;
}

export interface Arrival extends Pick<Download, "from" | "version" | "size" | "sha256"> {
  readonly file: Uint8Array;
  readonly stopped?: Refused;
}

export type Downloaded = { readonly arrival: Arrival } | Exclude<Answered, { readonly json: Schema.Json }>;

const arrivalOf = ({ from, version, size, sha256, content }: Download, held: HeldPart | undefined): Effect.Effect<Downloaded> => {
  const start = held?.bytes.byteLength ?? 0;
  if (from !== 0 && from !== start) return Effect.succeed({ malformed: `from is ${from}, and only ${start === 0 ? "0" : `0 or ${start}`} is right`, of: "download" });
  if (version === "") return Effect.succeed({ malformed: "version is empty, and a bridge without one leaves it out", of: "download" });
  if (from !== 0 && version !== held?.version) return Effect.succeed({ malformed: `from is ${from} with the version ${String(version)}, and resume has ${String(held?.version)}`, of: "download" });
  const parts = from === 0 || held === undefined ? [] : [held.bytes];
  return Stream.runForEach(content, (part) => Effect.sync(() => void parts.push(part))).pipe(
    Effect.match({ onSuccess: () => undefined, onFailure: refusalOf }),
    Effect.map((stopped): Downloaded => {
      const file = Buffer.concat(parts);
      const digest = digestOf(file);
      if (stopped === undefined && size !== undefined && size !== file.byteLength) return { malformed: `size is ${size}, and the file has ${file.byteLength} bytes`, of: "download" };
      if (stopped === undefined && sha256 !== undefined && sha256 !== digest) return { malformed: `sha256 is ${sha256}, and the file has ${digest}`, of: "download" };
      return { arrival: { from, file, ...(version === undefined ? {} : { version }), ...(size === undefined ? {} : { size }), ...(sha256 === undefined ? {} : { sha256 }), ...(stopped === undefined ? {} : { stopped }) } };
    }),
  );
};

const checkedFile = (file: OutgoingFile): OutgoingFile => ({
  ...file,
  content: Stream.suspend(() => {
    const read = createHash("sha256");
    return file.content.pipe(Stream.tap((part) => Effect.sync(() => void read.update(part))), Stream.onEnd(Effect.suspend(() => (read.digest("hex") === file.sha256 ? Effect.void : Effect.fail(new FileStopped())))));
  }),
});

const withCheckedFiles = (request: PostRequest): PostRequest => {
  const { files } = request.content;
  return files === undefined ? request : { ...request, content: { ...request.content, files: files.map(checkedFile) } };
};

const unsupported = (platform: string, op: string) => new ChatError.ChatError({ platform, op, reason: new ChatError.Unsupported({ capability: "history" }) });

type Offered = { readonly id: StepId; readonly step: OfferedStep; readonly answer: Deferred.Deferred<Readonly<Record<string, Redacted.Redacted<string>>>, WaitEnded> };

export interface EngineOptions {
  readonly bridge: Bridge;
  readonly account: string;
  readonly route: string;
  readonly reach: Reach;
  readonly session?: ReadonlyMap<string, Uint8Array>;
  readonly site?: SiteAddress;
  readonly directory?: string;
  readonly assets?: string;
  readonly known?: Known;
}

const chatWrites: ReadonlyArray<ChatOperation> = ["post", "edit", "delete"];

export const isOffered = ({ descriptor, messaging }: Bridge["capabilities"], route: string, operation: ChatOperation) =>
  descriptor.capabilities.includes(operation) && (!chatWrites.includes(operation) || messaging.some((held) => held.route === route && held.capability === "messaging.send"));

export interface Engine {
  readonly binding: Binding;
  readonly known: Known;
  readonly broken: () => ReadonlyArray<string>;
  readonly traffic: Traffic;
  readonly session: Session;
  readonly steps: Queue.Dequeue<Observed>;
  readonly events: Queue.Dequeue<Observed>;
  readonly stepIds: ReadonlyArray<string>;
  readonly epochs: ReadonlySet<string>;
  readonly signIn: Effect.Effect<void>;
  readonly signedIn: Effect.Effect<Answered>;
  readonly answer: (fields: Readonly<Record<string, Redacted.Redacted<string>>>) => Effect.Effect<boolean>;
  readonly connect: Effect.Effect<Answered | undefined>;
  readonly lacking: () => ReadonlyArray<string>;
  readonly stop: Effect.Effect<void>;
  readonly disconnect: Effect.Effect<void>;
  readonly address: (thread: string) => ThreadAddress;
  readonly history: (request: HistoryRequest) => Effect.Effect<Answered>;
  readonly post: (request: PostRequest) => Effect.Effect<Answered>;
  readonly edit: (request: EditRequest) => Effect.Effect<Answered>;
  readonly delete: (request: DeleteRequest) => Effect.Effect<Answered>;
  readonly fetchMessage: (thread: string, message: Message["id"]) => Effect.Effect<Answered>;
  readonly getThread: (thread: string) => Effect.Effect<Answered>;
  readonly download: (request: Omit<DownloadRequest, "resume">) => Effect.Effect<Answered>;
  readonly fetchFile: (request: Omit<DownloadRequest, "resume">, held?: HeldPart) => Effect.Effect<Downloaded>;
  readonly findPost: (id: WriteRequestId) => Effect.Effect<Answered>;
  readonly run: (operation: string, input: Schema.Json) => Effect.Effect<Answered>;
}

export const engineWith = ({ bridge, account, route, reach, session: saved = new Map(), site, directory = "", assets = "", known = openKnown() }: EngineOptions): Effect.Effect<Engine, never, Scope.Scope> =>
  Effect.gen(function* () {
    const { capabilities } = bridge;
    const { platform } = capabilities.descriptor;
    const session: Session = new Map(saved);
    const { traffic, fetch: send, webSocket } = networkOver(bridge, reach, site);
    const steps = yield* Queue.unbounded<Observed>();
    const events = yield* Queue.unbounded<Observed>();
    const whole = yield* Effect.scope;
    let binding: Binding = { account, route: RouteId.make(route), generation: 1 };
    let offered: Offered | undefined;
    let stepNumber = 0;
    let proven = yield* Deferred.make<Answered>();
    let checkpoints: ReadonlyArray<Checkpoint> = [];
    const stepIds: Array<string> = [];
    const epochs = new Set<string>();
    const broken: Array<string> = [];
    let open: { readonly connection: Connection; readonly scope: Scope.Closeable } | undefined;
    let latest: Connection | undefined;

    const hostNow = (): Host => {
      const { generation } = binding;
      return { binding, store: storeOver(session, () => binding.generation !== generation), directory, assets, fetch: send, webSocket, ...(site === undefined ? {} : { site }) };
    };

    const stopOffer = (cause: WaitEnded["cause"]) =>
      Effect.suspend(() => {
        const held = offered;
        offered = undefined;
        return held === undefined ? Effect.void : Effect.asVoid(Deferred.fail(held.answer, new WaitEnded({ stepId: held.id, cause })));
      });

    const attempt: SignIn = {
      attempt: LoginAttemptId.make("attempt-1"),
      redirect: "https://ownmcp.example/oauth",
      offer: <const Step extends OfferedStep>(step: Step) =>
        Effect.gen(function* () {
          yield* stopOffer("replaced");
          const id = StepId.make(`step-${(stepNumber += 1)}`);
          if (!allowsStep(capabilities.signIn, step, site)) return yield* new WaitEnded({ stepId: id, cause: "refused" });
          const answer = yield* Deferred.make<Readonly<Record<string, Redacted.Redacted<string>>>, WaitEnded>();
          offered = { id, step, answer };
          stepIds.push(id);
          yield* Queue.offer(steps, observed(OfferedStep, "step", step));
          return (yield* Deferred.await(answer)) as StepAnswer<Step>;
        }),
    };

    const signIn = Effect.gen(function* () {
      proven = yield* Deferred.make<Answered>();
      const done = proven;
      yield* Effect.scoped(bridge.signIn(hostNow(), attempt)).pipe(
        Effect.match({ onSuccess: (identity) => observed(ProvenIdentity, "identity", identity), onFailure: refusalOf }),
        Effect.catchDefect((defect) => Effect.succeed(refusalOf(defect))),
        Effect.flatMap((answer) => Effect.andThen(stopOffer("interrupted"), Deferred.succeed(done, answer))),
        Effect.forkIn(whole),
      );
    });

    const continued = ({ scope, epoch, after }: Checkpoint) => {
      const before = checkpoints.find((checkpoint) => checkpoint.scope === scope);
      const expected = before === undefined || before.epoch !== epoch ? null : before.value;
      return after === expected ? undefined : `the checkpoint of ${scope} follows ${String(after)}, and the saved one is ${String(expected)}`;
    };

    const arrived = (event: BridgeEvent) =>
      Effect.sync(() => {
        const checkpoint = event._tag === "Batch" ? event.checkpoint : undefined;
        const seen = observed(BridgeEvent, event._tag, event);
        const unfollowed = checkpoint === undefined ? undefined : continued(checkpoint);
        const told = unfollowed === undefined ? seen : { malformed: unfollowed, of: event._tag };
        Queue.offerUnsafe(events, told);
        if ("malformed" in told) broken.push(`${told.of} breaks the contract: ${told.malformed.replaceAll(/\s+/gu, " ")}`);
        if ("malformed" in seen) return;
        if (checkpoint !== undefined) {
          checkpoints = [...checkpoints.filter(({ scope }) => scope !== checkpoint.scope), checkpoint];
          epochs.add(at(checkpoint.scope, checkpoint.epoch));
        }
        known.take(binding, event);
      });

    const closed = Effect.suspend(() => {
      const held = open;
      open = undefined;
      return held === undefined ? Effect.void : Scope.close(held.scope, Exit.void);
    });

    const retired = Effect.sync(() => void (binding = { ...binding, generation: binding.generation + 1 }));

    const stop = Effect.ensuring(closed, retired);

    const disconnect = Effect.andThen(retired, closed);

    const connect = Effect.gen(function* () {
      yield* stop;
      const scope = yield* Scope.fork(whole);
      const connected = yield* Effect.exit(bridge.connect(hostNow(), checkpoints).pipe(Effect.provideService(Scope.Scope, scope), Effect.onInterrupt(() => Scope.close(scope, Exit.void))));
      if (Exit.isFailure(connected)) {
        yield* Scope.close(scope, connected);
        return refusalOf(Option.getOrUndefined(Exit.findErrorOption(connected)) ?? connected.cause);
      }
      open = { connection: connected.value, scope };
      latest = connected.value;
      yield* connected.value.events.pipe(
        Stream.runForEach(arrived),
        Effect.catch((error) => Queue.offer(events, { malformed: `the events ended with ${JSON.stringify(refusalOf(error))}`, of: "events" })),
        Effect.forkIn(scope, { startImmediately: true }),
      );
      return undefined;
    });

    const lacking = () => {
      const connection = open?.connection;
      const chat = capabilities.descriptor.capabilities.filter((operation) => isOffered(capabilities, route, operation) && connection?.[operation] === undefined);
      const own = capabilities.operations.filter(({ name, effect }) => connection?.operations?.[name]?.effect !== effect);
      return [...chat, ...own.map(({ name }) => name)];
    };

    const declares = (operation: ChatOperation) => capabilities.descriptor.capabilities.includes(operation);

    const answered = <A, B>(op: string, isDeclared: boolean, use: (connection: Connection) => Effect.Effect<A, unknown> | undefined, judge: (value: A) => B): Effect.Effect<B | Refused> =>
      Effect.suspend((): Effect.Effect<A, unknown> => {
        if (!isDeclared) return Effect.fail(unsupported(platform, op));
        const asking = latest === undefined ? undefined : use(latest);
        return asking ?? Effect.fail(`capabilities.json names ${op}, and the connection has no function for it`);
      }).pipe(
        Effect.match({ onSuccess: judge, onFailure: refusalOf }),
        Effect.catchDefect((defect) => Effect.succeed(refusalOf(defect))),
      );

    const asked = <A>(op: string, isDeclared: boolean, use: (connection: Connection) => Effect.Effect<A, BridgeFailure> | undefined, schema: Schema.Codec<unknown, unknown>): Effect.Effect<Answered> => answered(op, isDeclared, use, (value) => observed(schema, op, value));

    const fetchFile: Engine["fetchFile"] = (request, held) =>
      answered(
        "download",
        declares("download"),
        (connection) => {
          const asking = connection.download?.({ ...request, ...(held === undefined ? {} : { resume: { from: held.bytes.byteLength, version: held.version } }) });
          return asking === undefined ? undefined : Effect.scoped(Effect.flatMap(asking, (download) => arrivalOf(download, held)));
        },
        (downloaded) => downloaded,
      );

    const address = (thread: string): ThreadAddress => ({ platform, account, id: ThreadId.make(thread) });

    return {
      get binding() {
        return binding;
      },
      known,
      broken: () => broken,
      traffic,
      session,
      steps,
      events,
      stepIds,
      epochs,
      signIn,
      signedIn: Effect.suspend(() => Deferred.await(proven)),
      answer: (fields) => Effect.suspend(() => (offered === undefined ? Effect.succeed(false) : Deferred.succeed(offered.answer, fields))),
      connect,
      lacking,
      stop,
      disconnect,
      address,
      history: (request) => asked("history", declares("history"), (connection) => connection.history?.(request), HistoryAnswer),
      post: (request) => asked("post", declares("post"), (connection) => connection.post?.(withCheckedFiles(request)), WriteOutcome),
      edit: (request) => asked("edit", declares("edit"), (connection) => connection.edit?.(request), WriteOutcome),
      delete: (request) => asked("delete", declares("delete"), (connection) => connection.delete?.(request), WriteOutcome),
      fetchMessage: (thread, message) => asked("fetchMessage", declares("fetchMessage"), (connection) => connection.fetchMessage?.(address(thread), message), Message),
      getThread: (thread) => asked("getThread", declares("getThread"), (connection) => connection.getThread?.(address(thread)), ThreadInfo),
      download: (request) => Effect.map(fetchFile(request), (seen) => ("arrival" in seen ? (seen.arrival.stopped ?? { json: new TextDecoder().decode(seen.arrival.file) }) : seen)),
      fetchFile,
      findPost: (id) => asked("findPost", declares("findPost"), (connection) => connection.findPost?.(id), Schema.NullOr(Posted)),
      run: (operation, input) => {
        const declared = capabilities.operations.find(({ name }) => name === operation);
        return asked(
          operation,
          declared !== undefined,
          (connection): Effect.Effect<unknown, BridgeFailure> | undefined => {
            const held = connection.operations?.[operation];
            if (held === undefined || held.effect !== declared?.effect) return undefined;
            return held.effect === "read" ? held.run(input) : held.run(input, WriteRequestId.make("write-1"));
          },
          declared?.effect === "write" ? WriteOutcome : Schema.Json,
        );
      },
    };
  });
