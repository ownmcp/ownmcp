import { type Bridge, ChatError, defineBridge, type Host, RequestRefused } from "@ownmcp.dev/bridge-sdk";
import type { InputField, SignIn, StepPlace, WaitEnded } from "@ownmcp.dev/bridge-sdk/attempt";
import type { BridgeEvent, BridgeFailure, Change, Checkpoint, Connection, HealthState, ThreadInfo } from "@ownmcp.dev/bridge-sdk/connect";
import { HistoryRequestId, type HistoryAnswer, type HistoryRequest } from "@ownmcp.dev/bridge-sdk/history";
import { type Alias, MessageId, OccurrenceId, PersonId, Position, type ProvenIdentity, type ThreadAddress, ThreadId } from "@ownmcp.dev/bridge-sdk/identity";
import { bounded, type Download, type DownloadRequest, DownloadStopped, type OutgoingFile } from "@ownmcp.dev/bridge-sdk/media";
import { type Message, validMentions } from "@ownmcp.dev/bridge-sdk/message";
import type { Posted, PostRequest, WriteOutcome, WriteRequestId } from "@ownmcp.dev/bridge-sdk/post";
import type { SessionStoreError } from "@ownmcp.dev/bridge-sdk/session-store";
import type { HeldState, StateChanges } from "@ownmcp.dev/bridge-sdk/state-format";
import { Cause, DateTime, Deferred, Duration, Effect, Fiber, Option, Queue, type Redacted, Redacted as Secret, Schema, type Scope, Stream } from "effect";
import capabilities from "./capabilities.json";
import { type Happening, type Mark, Sent } from "./happening.ts";
import { callOrigin, clientHeader, digestHeader, type Hello, namedAddress, Pushed, sizeHeader, socketOrigin, Welcome } from "./service.ts";
import { withinTurns } from "./time.ts";

const platform = capabilities.descriptor.platform;

const FirstSession = Schema.fromJsonString(Schema.Struct({ token: Schema.String, who: Schema.String }));

const Session = Schema.fromJsonString(Schema.Struct({ token: Schema.String, person: Schema.String }));

type Session = typeof Session.Type;

const Frame = Schema.fromJsonString(Schema.Union([Pushed, Welcome]));

type Frame = typeof Frame.Type;

const sessionKey = "session";

const renewalKey = "renewal";

const renewalLimit = Duration.seconds(30);

const renewalAfterTheEnd = Duration.seconds(3);

const firstPause = Duration.millis(20);

const longestPause = Duration.seconds(1);

const readOnly = ["history", "fetchMessage", "download", "getThread"] as const;

const covered = capabilities.reads.flatMap((read) => read.covered);

const bytesOf = (session: Session) => new TextEncoder().encode(Schema.encodeSync(Session)(session));

export const savedSession = (session: Session): HeldState => new Map([[sessionKey, bytesOf(session)]]);

const sessionIn = <A>(schema: Schema.Codec<A, string>, held: HeldState) => Schema.decodeUnknownOption(schema)(new TextDecoder().decode(held.get(sessionKey)));

const state: StateChanges = {
  migrate: (_, held) => {
    const { token, who } = Option.getOrThrow(sessionIn(FirstSession, held));
    return new Map([...held, ...savedSession({ token, person: who })]);
  },
  opens: (held) => Option.isSome(sessionIn(Session, held)),
};

const instant = (at: string) => DateTime.makeUnsafe(at);

const failure = (op: string, reason: ChatError.ChatErrorReason) => new ChatError.ChatError({ platform, op, reason });

const away = (op: string) => failure(op, new ChatError.PlatformUnavailable({ retry: "retry" }));

const readFrame = Schema.decodeUnknownOption(Frame);

const opened = (host: Host, hello: (typeof Hello.Type)["hello"], origin = socketOrigin) =>
  Effect.gen(function* () {
    const frames = yield* Queue.unbounded<Frame, Cause.Done>();
    const socket = yield* Effect.acquireRelease(
      Effect.sync(() => {
        const made = host.webSocket(`${origin}/socket`, { headers: { [clientHeader]: "1" } });
        made.addEventListener("open", () => made.send(JSON.stringify({ hello })));
        made.addEventListener("message", ({ data }) => Option.match(readFrame(data), { onNone: () => Queue.endUnsafe(frames), onSome: (frame) => Queue.offerUnsafe(frames, frame) }));
        for (const end of ["close", "error"]) made.addEventListener(end, () => Queue.endUnsafe(frames));
        return made;
      }),
      (held) => Effect.sync(() => held.close()),
    );
    return { frames, send: (frame: Schema.Json) => Effect.sync(() => socket.send(JSON.stringify(frame))) };
  });

const saved = (host: Host) => Effect.map(host.store.get(sessionKey), Option.map((bytes) => Schema.decodeUnknownSync(Session)(new TextDecoder().decode(bytes))));

const place: StepPlace = { device: "other_device", destination: "Linked devices", action: "Confirm this device", outcome: "This step ends by itself" };

const signIn = (host: Host, attempt: SignIn): Effect.Effect<ProvenIdentity, BridgeFailure | WaitEnded, Scope.Scope> =>
  Effect.gen(function* () {
    const known = Option.getOrUndefined(yield* saved(host));
    const { frames, send } = yield* opened(host, { token: known?.token ?? null, after: null, signsIn: true });
    const stopped = yield* Deferred.make<never, WaitEnded>();
    const offered = <A>(step: Effect.Effect<A, WaitEnded>) => step.pipe(Effect.catchTag("WaitEnded", (ended) => (ended.cause === "replaced" ? Effect.void : Deferred.fail(stopped, ended))), Effect.forkScoped({ startImmediately: true }));
    let asked: string | undefined;
    const next = Queue.take(frames).pipe(Effect.catch(() => Effect.fail(away("signIn"))));
    for (;;) {
      const frame = yield* Effect.raceFirst(next, Deferred.await(stopped));
      if ("welcome" in frame) continue;
      const { happening, number } = frame;
      switch (happening._tag) {
        case "CodeShown": {
          const { scan, type, until } = happening;
          const code = scan === undefined ? { text: type ?? "" } : { qr: scan, ...(type === undefined ? {} : { text: type }) };
          yield* offered(attempt.offer({ _tag: "Display", place, code, ...(until === undefined ? {} : { expiresAt: instant(until) }) }));
          break;
        }
        case "SecretAsked": {
          const { secret, unlocks } = happening;
          const fields: readonly [InputField] = [{ name: secret, label: secret, secret: true }];
          const step = { place, fields, ...(asked === secret ? { refused: true as const } : {}) };
          asked = secret;
          const answered = (answer: Readonly<Record<string, Redacted.Redacted<string>>>) => send({ secrets: Object.fromEntries(Object.entries(answer).map(([name, value]) => [name, Secret.value(value)])) });
          yield* offered(Effect.flatMap(attempt.offer({ _tag: unlocks === true ? "Unlock" : "Input", ...step }), answered));
          break;
        }
        case "SignInRefused":
          yield* send({ took: number });
          return yield* failure("signIn", new ChatError.Unauthenticated({ detail: happening.why }));
        case "SignedIn": {
          const { space, who, name, token } = happening;
          yield* host.store.transact([sessionKey, renewalKey], () => ({ set: savedSession({ token, person: who }), remove: [renewalKey], result: undefined }));
          yield* send({ took: number });
          return { authority: space, subject: who, ...(name === undefined ? {} : { displayName: name }) };
        }
        default:
      }
      yield* send({ took: number });
    }
  });

type Known = { readonly host: Host; readonly mine: Set<string> };

const addressIn = ({ binding }: Host, chat: string): ThreadAddress => ({ platform, account: binding.account, id: ThreadId.make(chat) });

const mentionsOf = ({ mine }: Known, text: string, marks: ReadonlyArray<Mark> = []) => validMentions(text, marks.map(({ who, start, end }) => ({ kind: "user", id: who, start, end, isSelf: mine.has(who) })));

const messageOf = (known: Known, { chat, id, at, from, name, mine, text = "", marks, answers, files = [], hides, until }: Sent): Message => {
  const shown = { id: MessageId.make(id), thread: addressIn(known.host, chat), timestamp: instant(at) };
  const hidden = { ...shown, ...(from === undefined ? {} : { authorId: PersonId.make(from) }) };
  if (hides === "timer") return { ...hidden, contentState: "expiring", ...(until === undefined ? {} : { expiresAt: instant(until) }) };
  if (hides !== undefined) return { ...hidden, contentState: hides === "once" ? "view_once" : "withheld" };
  const isSelf = mine ?? (from === undefined ? null : known.mine.has(from));
  return {
    ...shown,
    contentState: "normal",
    author: { id: from === undefined ? null : PersonId.make(from), ...(name === undefined ? {} : { name }), isSelf },
    text,
    mentions: mentionsOf(known, text, marks),
    ...(answers === undefined ? {} : { replyTo: { messageId: answers } }),
    attachments: files,
  };
};

const threadOf = (known: Known, { chat, kind, name, topic, under, readOnly: isReadOnly }: Extract<Happening, { readonly _tag: "ChatSeen" }>): ThreadInfo => ({
  thread: addressIn(known.host, chat),
  kind,
  ...(name === undefined ? {} : { name }),
  ...(topic === undefined ? {} : { topic }),
  ...(under === undefined ? {} : { parent: { kind: under.kind, id: ThreadId.make(under.id) } }),
  ...(isReadOnly === undefined ? {} : { capabilities: readOnly }),
});

const occurred = ({ event, at }: { readonly event?: string; readonly at?: string }) => ({ ...(event === undefined ? {} : { occurrence: OccurrenceId.make(event) }), ...(at === undefined ? {} : { timestamp: instant(at) }) });

const timesOf = (messages: ReadonlyArray<Sent>) => {
  const times = messages.map(({ at }) => at).toSorted();
  const [since, until] = [times[0], times.at(-1)];
  return since === undefined || until === undefined ? {} : { since: instant(since), until: instant(until) };
};

const emptied = (known: Known, happening: Extract<Happening, { readonly _tag: "ChatEmptied" | "ChatGone" }>) => ({ ...occurred(happening), thread: addressIn(known.host, happening.chat), ...(happening.upTo === undefined ? {} : { lastMessageAt: instant(happening.upTo) }) });

const changeOf = (known: Known, happening: Happening): Change | undefined => {
  switch (happening._tag) {
    case "MessageSent":
      return { _tag: "MessageCreated", ...occurred({ ...happening }), message: messageOf(known, happening.message) };
    case "MessageChanged":
      return { _tag: "MessageEdited", ...occurred(happening), thread: addressIn(known.host, happening.chat), messageId: MessageId.make(happening.id), content: { text: happening.text, mentions: mentionsOf(known, happening.text, happening.marks) } };
    case "MessageGone":
      return { _tag: "MessageDeleted", ...occurred(happening), ...(happening.chat === undefined ? {} : { thread: addressIn(known.host, happening.chat) }), messageId: MessageId.make(happening.id) };
    case "Reacted": {
      const reaction = { ...occurred(happening), thread: addressIn(known.host, happening.chat), messageId: MessageId.make(happening.id), userId: PersonId.make(happening.who) };
      return happening.sign === null ? { _tag: "ReactionRemoved", ...reaction } : { _tag: "ReactionAdded", ...reaction, emoji: happening.sign };
    }
    case "ChatSeen":
      return { _tag: "ThreadUpdated", ...occurred({ ...happening }), info: threadOf(known, happening) };
    case "ChatEmptied":
      return { _tag: "ThreadCleared", ...emptied(known, happening), ...(happening.keepsStarred === undefined ? {} : { keepsStarred: happening.keepsStarred }) };
    case "ChatGone":
      return { _tag: "ThreadDeleted", ...emptied(known, happening) };
    case "PersonSeen": {
      const { who, name, handle, mine } = happening;
      return { _tag: "PersonUpdated", ...occurred({ ...happening }), person: { id: PersonId.make(who), ...(name === undefined ? {} : { name }), ...(handle === undefined ? {} : { handle }), isSelf: mine ?? known.mine.has(who) } };
    }
    case "RowSeen":
      return { _tag: "RowObserved", ...occurred({ ...happening }), entity: happening.kind, key: happening.key, row: happening.fields };
    case "RowGone":
      return { _tag: "RowRemoved", ...occurred({ ...happening }), entity: happening.kind, key: happening.key };
    default:
      return undefined;
  }
};

const aliasOf = ({ kind, old, now, learned: evidence }: Extract<Happening, { readonly _tag: "SameAs" }>): Alias => {
  switch (kind) {
    case "person":
      return { kind, from: PersonId.make(old), to: PersonId.make(now), evidence };
    case "thread":
      return { kind, from: ThreadId.make(old), to: ThreadId.make(now), evidence };
    case "message":
      return { kind, from: MessageId.make(old), to: MessageId.make(now), evidence };
  }
};

const requestOf = (request: string | undefined) => (request === undefined ? {} : { request: HistoryRequestId.make(request) });

const eventOf = (known: Known, happening: Happening, again: boolean, checkpoint?: Checkpoint): BridgeEvent | undefined => {
  const change = changeOf(known, happening);
  if (change !== undefined) return { _tag: "Batch", source: again ? "repair" : "live", changes: [change], ...(checkpoint === undefined ? {} : { checkpoint }) };
  switch (happening._tag) {
    case "HistoryPushed":
      return { _tag: "Batch", source: "history", ...requestOf(happening.request), changes: happening.messages.map((message) => ({ _tag: "MessageCreated", message: messageOf(known, message) })) };
    case "HistoryEnded":
      return { _tag: "HistoryDone", ...requestOf(happening.request), more: happening.more };
    case "SameAs":
      if (known.mine.has(happening.old)) known.mine.add(happening.now);
      return { _tag: "AliasFound", alias: aliasOf(happening) };
    case "Receipt": {
      const { chat, id, who, state, at, andBefore } = happening;
      return { _tag: "PostUpdated", update: { thread: addressIn(known.host, chat), messageId: MessageId.make(id), state, ...(who === undefined ? {} : { recipient: PersonId.make(who) }), ...(at === undefined ? {} : { timestamp: instant(at) }), ...(andBefore === undefined ? {} : { upTo: andBefore }) } };
    }
    case "EventsMissed": {
      const { chat, from, to } = happening;
      return { _tag: "SyncGap", source: "repair", changeKinds: ["MessageCreated"], ...(chat === undefined ? {} : { thread: addressIn(known.host, chat) }), ...(from === undefined || to === undefined ? {} : { range: { from: Position.make(from), to: Position.make(to) } }) };
    }
    case "Paused":
      return { _tag: "Health", state: "rate_limited", ...(happening.until === undefined ? {} : { until: instant(happening.until) }) };
    case "SessionEnded":
      return { _tag: "Health", state: happening.why };
    default:
      return undefined;
  }
};

const Older = Schema.Union([Schema.Struct({ later: Schema.Literal(true) }), Schema.Struct({ messages: Schema.Array(Sent), reached: Schema.NullOr(Schema.String), more: Schema.Boolean, starts: Schema.optionalKey(Schema.String) })]);

const vanishing = { hides: Schema.optionalKey(Schema.Literal("timer")), until: Schema.optionalKey(Schema.DateTimeUtcFromString) };

const Accepted = Schema.Struct({ id: Schema.optionalKey(Schema.String), at: Schema.optionalKey(Schema.String), reference: Schema.optionalKey(Schema.String), ...vanishing });

type Accepted = typeof Accepted.Type;

const Held = Schema.NullOr(Schema.Struct({ id: Schema.String, chat: Schema.String, at: Schema.DateTimeUtcFromString, ...vanishing }));

const live = (change: Change): BridgeEvent => ({ _tag: "Batch", source: "live", changes: [change] });

const reasonOf = (response: Response): ChatError.ChatErrorReason => {
  if (response.status === 401) return new ChatError.Unauthenticated({});
  if (response.status === 403) return new ChatError.Forbidden({});
  if (response.status === 404) return new ChatError.NotFound({});
  if (response.status === 429) return new ChatError.RateLimited({ retryAfter: Duration.seconds(Number(response.headers.get("retry-after"))) });
  return new ChatError.InvalidResponse({});
};

const notSent = () => new ChatError.Transport({ retry: "retry" });

const uploadRefusalOf = (response: Response) => {
  const reason = reasonOf(response);
  return reason._tag === "InvalidResponse" ? notSent() : reason;
};

const connect = (host: Host, checkpoints: ReadonlyArray<Checkpoint>): Effect.Effect<Connection, BridgeFailure, Scope.Scope> =>
  Effect.gen(function* () {
    const session = Option.getOrUndefined(yield* saved(host));
    if (session === undefined) return yield* failure("connect", new ChatError.Unauthenticated({}));
    let { token } = session;
    const { person } = session;
    const services = yield* Effect.context<never>();
    const known: Known = { host, mine: new Set([person]) };
    let health: HealthState = "disconnected";
    const ending = new AbortController();
    let renewing: Fiber.Fiber<void, SessionStoreError> | undefined;
    const held = checkpoints.find((checkpoint) => checkpoint.scope === "account");
    let after = held === undefined ? null : { numbering: held.epoch, place: held.value };
    let numbering = held?.epoch;
    let origin = socketOrigin;
    const events = yield* Queue.unbounded<BridgeEvent>();
    const begun = yield* Deferred.make<void>();
    const report = (event: BridgeEvent) => Effect.asVoid(Queue.offer(events, event));
    const reportHealth = (next: HealthState, from?: ReadonlyArray<HealthState>) =>
      Effect.suspend(() => {
        if (from !== undefined && !from.includes(health)) return Effect.void;
        health = next;
        return report({ _tag: "Health", state: next });
      });

    const call = (path: string, signal: AbortSignal, given: string, body?: Schema.Json, redirect: "follow" | "manual" = "follow") => host.fetch(`${callOrigin}${path}`, { signal, redirect, method: body === undefined ? "GET" : "POST", headers: { authorization: given }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });

    const answerTo = (op: string, path: string, given: string, body?: Schema.Json) => Effect.tryPromise({ try: (signal) => call(path, signal, given, body), catch: () => away(op) });

    const decoded = <A>(op: string, schema: Schema.Codec<A, unknown>, response: Response) =>
      Effect.gen(function* () {
        if (!response.ok) return yield* failure(op, reasonOf(response));
        const json = yield* Effect.tryPromise({ try: (): Promise<unknown> => response.json(), catch: () => failure(op, new ChatError.InvalidResponse({})) });
        return yield* Schema.decodeUnknownEffect(schema)(json).pipe(Effect.mapError(() => failure(op, new ChatError.InvalidResponse({}))));
      });

    const renewal = Effect.uninterruptibleMask((interruptible) =>
      Effect.gen(function* () {
        const isMarked = yield* host.store.transact([renewalKey], (marks) => (marks.has(renewalKey) ? { result: true } : { set: new Map([[renewalKey, new Uint8Array([1])]]), result: false }));
        if (isMarked) return;
        if (ending.signal.aborted) return yield* host.store.transact([renewalKey], () => ({ remove: [renewalKey], result: undefined }));
        const request = Effect.flatMap(answerTo("renew", "/renew", token, { token }), (response) => decoded("renew", Schema.Struct({ token: Schema.String }), response));
        const answer = yield* interruptible(Effect.option(Effect.timeout(request, renewalLimit)));
        if (Option.isNone(answer)) return;
        yield* host.store.transact([sessionKey, renewalKey], () => ({ set: savedSession({ token: answer.value.token, person }), remove: [renewalKey], result: undefined }));
        token = answer.value.token;
      }),
    );

    const renewed = (given: string) =>
      Effect.suspend(() => {
        if (ending.signal.aborted || token !== given) return Effect.void;
        if (renewing !== undefined) return Fiber.join(renewing);
        const started = Effect.runForkWith(services)(renewal);
        renewing = started;
        started.addObserver(() => (renewing = undefined));
        return Fiber.join(started);
      });

    const settled = Effect.suspend(() => (renewing === undefined ? Effect.void : Effect.asVoid(Fiber.await(renewing))));

    yield* Effect.addFinalizer(() =>
      Effect.gen(function* () {
        yield* withinTurns(settled, renewalAfterTheEnd);
        if (renewing !== undefined) yield* Fiber.interrupt(renewing);
      }),
    );

    const theEnd = Effect.callback<void>((resume) => {
      const end = () => resume(Effect.void);
      if (ending.signal.aborted) return end();
      ending.signal.addEventListener("abort", end, { once: true });
      return Effect.sync(() => ending.signal.removeEventListener("abort", end));
    });

    const whileOpen = <Other, A, E, R>(over: () => Other, running: Effect.Effect<A, E, R>): Effect.Effect<A, E | Other, R> => Effect.suspend((): Effect.Effect<A, E | Other, R> => (ending.signal.aborted ? Effect.fail(over()) : Effect.raceFirst(running, Effect.andThen(theEnd, Effect.suspend(() => Effect.fail(over()))))));

    const unlessOver = <A, E, R>(sending: Effect.Effect<A, E, R>) => Effect.suspend(() => (ending.signal.aborted ? Effect.never : sending));

    const signed = <E>(sending: (given: string) => Effect.Effect<Response, E>): Effect.Effect<Response, E | SessionStoreError> =>
      Effect.gen(function* () {
        const send = (given: string) => unlessOver(sending(given));
        const given = token;
        const first = yield* send(given);
        if (first.status !== 401) return first;
        yield* renewed(given);
        const last = token === given ? first : yield* send(token);
        if (last.status === 401 && !ending.signal.aborted) yield* reportHealth("signed_out", ["ready", "disconnected"]);
        return last;
      });

    const read = <A>(op: string, schema: Schema.Codec<A, unknown>, path: string, body?: Schema.Json) => whileOpen(() => away(op), Effect.flatMap(signed((given) => answerTo(op, path, given, body)), (response) => decoded(op, schema, response)));

    const checkpointOf = (happening: Happening): Checkpoint | undefined => {
      if (!("place" in happening) || happening.place === undefined || numbering === undefined) return undefined;
      const checkpoint = { scope: "account", epoch: numbering, after: after?.place ?? null, value: happening.place };
      after = { numbering, place: happening.place };
      return checkpoint;
    };

    let pause = firstPause;

    const listen = Effect.gen(function* () {
      const given = token;
      const { frames, send } = yield* opened(host, { token: given, after, signsIn: false }, origin);
      for (;;) {
        const taken = yield* Effect.option(Queue.take(frames));
        if (Option.isNone(taken)) return "lost" as const;
        const frame = taken.value;
        if ("welcome" in frame) {
          pause = firstPause;
          yield* host.store.transact([renewalKey], () => (renewing === undefined ? { remove: [renewalKey], result: undefined } : { result: undefined }));
          yield* reportHealth("ready");
          if (after !== null && after.numbering !== frame.numbering) {
            yield* report({ _tag: "SyncGap", source: "repair", changeKinds: ["MessageCreated"] });
            after = null;
          }
          ({ numbering } = frame);
          continue;
        }
        const { happening, number, again = false } = frame;
        if (happening._tag === "TokenEnds") yield* renewed(token);
        if (happening._tag === "SessionEnded") {
          if (happening.why === "signed_out") yield* settled;
          if (happening.why === "signed_out" && token !== given) return "lost" as const;
          health = happening.why;
        }
        if (happening._tag === "AddressNamed") origin = namedAddress(happening.host);
        const event = eventOf(known, happening, again, checkpointOf(happening));
        if (event !== undefined) yield* report(event);
        yield* send({ took: number });
        if (happening._tag === "SessionEnded") return "over" as const;
      }
    }).pipe(Effect.scoped);

    yield* report({ _tag: "Health", state: health });
    yield* Effect.gen(function* () {
      yield* Deferred.await(begun);
      while ((yield* listen) === "lost") {
        yield* reportHealth("disconnected", ["ready"]);
        yield* Effect.sleep(pause);
        pause = Duration.min(Duration.times(pause, 2), longestPause);
      }
    }).pipe(Effect.catch((error) => Effect.die(error)), Effect.forkScoped);

    const history = ({ id, thread, direction, from, limit }: HistoryRequest): Effect.Effect<HistoryAnswer, BridgeFailure> =>
      Effect.gen(function* () {
        if (direction === "forward") return yield* failure("history", new ChatError.InvalidRequest({}));
        const before = from === undefined ? null : typeof from === "string" ? from : from.messageId;
        const older = yield* read("history", Older, "/older", { request: id, chat: thread.id, before, limit });
        if ("later" in older) return { _tag: "Pending", request: id };
        const rows = older.messages.map((message) => messageOf(known, message));
        const newest = before ?? rows[0]?.id ?? older.starts;
        return {
          _tag: "Page",
          rows,
          ...(older.reached === null ? {} : { reached: Position.make(older.reached) }),
          more: older.more ? "yes" : "no",
          ...(older.starts === undefined || newest === undefined ? {} : { coverage: { from: Position.make(older.starts), to: Position.make(newest), ...(before === null ? timesOf(older.messages) : {}), covered } }),
        };
      });

    const postedOf = (id: string, thread: ThreadAddress, timestamp: Posted["timestamp"], { hides, until }: Pick<Accepted, "hides" | "until">): Posted => ({
      id: MessageId.make(id),
      thread,
      timestamp,
      authorId: PersonId.make(person),
      contentState: hides === "timer" ? "expiring" : "normal",
      ...(until === undefined ? {} : { expiresAt: until }),
    });

    const linkOf =
      (request: WriteRequestId, thread: ThreadAddress) =>
      (accepted: Accepted): BridgeEvent | undefined => {
        const { id, at } = accepted;
        if (id === undefined) return undefined;
        if (at === undefined) return { _tag: "SyncGap", source: "live", changeKinds: ["MessageCreated"], thread };
        return { _tag: "PostLinked", request, posted: postedOf(id, thread, instant(at), accepted) };
      };

    const write = (path: string, id: WriteRequestId, thread: ThreadAddress, body: Schema.JsonObject, eventFor: (accepted: Accepted) => BridgeEvent | undefined): Effect.Effect<WriteOutcome> =>
      Effect.suspend(() => {
        let mayHaveLeft = false;
        const send = (given: string) =>
          Effect.tryPromise((signal) => {
            mayHaveLeft = true;
            return call(path, signal, given, { ...body, key: id, chat: thread.id }, "manual");
          }).pipe(Effect.tap(({ status }) => Effect.sync(() => void (mayHaveLeft = status !== 401))));
        const answered = Effect.gen(function* () {
          const response = yield* signed(send);
          const reason = response.ok ? undefined : reasonOf(response);
          if (reason?._tag === "InvalidResponse") return { _tag: "Unknown", request: id } as const;
          if (reason !== undefined) return { _tag: "Rejected", request: id, reason } as const;
          const accepted = Schema.decodeUnknownSync(Accepted)(yield* Effect.tryPromise((): Promise<unknown> => response.json()));
          const event = eventFor(accepted);
          if (event !== undefined) yield* report(event);
          return { _tag: "Submitted", request: id, ...(accepted.reference === undefined ? {} : { reference: accepted.reference }) } as const;
        });
        return whileOpen(notSent, answered).pipe(Effect.catchCause(() => Effect.succeed(mayHaveLeft ? ({ _tag: "Unknown", request: id } as const) : ({ _tag: "Rejected", request: id, reason: notSent() } as const))));
      });

    const findPost = (id: WriteRequestId): Effect.Effect<Posted | null, BridgeFailure> =>
      Effect.map(read("findPost", Held, `/post?key=${encodeURIComponent(id)}`), (held) => (held === null ? null : postedOf(held.id, addressIn(host, held.chat), held.at, held)));

    const uploaded = (upload: string, { content }: OutgoingFile) => {
      let from = 0;
      return Stream.runForEach(content, (part) =>
        Effect.gen(function* () {
          const query = new URLSearchParams({ upload, from: String(from) });
          const response = yield* signed((given) => Effect.tryPromise({ try: (signal) => host.fetch(`${callOrigin}/part?${query}`, { signal, method: "POST", headers: { authorization: given }, body: part.slice() }), catch: notSent })).pipe(Effect.catchTag(["WriterRetired", "KeyUnread"], () => Effect.fail(notSent())));
          if (!response.ok) return yield* Effect.fail(uploadRefusalOf(response));
          from += part.byteLength;
        }),
      );
    };

    const withFiles = new Map<WriteRequestId, WriteOutcome>();

    const sendWithFiles = ({ id, thread, content: { text, mentions = [] } }: PostRequest, files: ReadonlyArray<OutgoingFile>): Effect.Effect<WriteOutcome> =>
      whileOpen(notSent, Effect.forEach(files, (file, index) => Effect.as(uploaded(`${id}-${index}`, file), { upload: `${id}-${index}`, name: file.name, contentType: file.contentType }))).pipe(
        Effect.catchTag("FileStopped", () => Effect.fail(notSent())),
        Effect.flatMap((named) => write("/send", id, thread, { text, mentions, files: named }, linkOf(id, thread))),
        Effect.catch((reason) => Effect.succeed({ _tag: "Rejected", request: id, reason } as const)),
      );

    const post = (request: PostRequest): Effect.Effect<WriteOutcome> =>
      Effect.suspend(() => {
        const { id, thread, content: { text, mentions = [], files = [] } } = request;
        if (files.length === 0) return write("/send", id, thread, { text, mentions }, linkOf(id, thread));
        const earlier = withFiles.get(id);
        if (earlier !== undefined) return Effect.succeed(earlier);
        withFiles.set(id, { _tag: "Unknown", request: id });
        return Effect.tap(sendWithFiles(request, files), (outcome) => Effect.sync(() => void (outcome._tag === "Rejected" ? withFiles.delete(id) : withFiles.set(id, outcome))));
      });

    const download = ({ attachment, maxBytes, resume }: DownloadRequest): Effect.Effect<Download, BridgeFailure | DownloadStopped, Scope.Scope> => {
      const answered = Effect.gen(function* () {
        const address = yield* read("download", Schema.String, `/file?id=${encodeURIComponent(attachment.id)}`);
        const own = yield* Effect.acquireRelease(Effect.sync(() => new AbortController()), (held) => Effect.sync(() => held.abort()));
        const signal = AbortSignal.any([own.signal, ending.signal]);
        const asked = (headers: Readonly<Record<string, string>>) => unlessOver(Effect.tryPromise({ try: () => host.fetch(address, { signal, headers }), catch: (error) => (error instanceof RequestRefused ? failure("download", new ChatError.Forbidden({})) : away("download")) }));
        const first = yield* asked(resume === undefined ? {} : { range: `bytes=${resume.from}-`, "if-range": resume.version });
        const response = first.status === 416 ? yield* asked({}) : first;
        const { body, headers, ok, status } = response;
        if (status === 404 || status === 410) return yield* new DownloadStopped({ reason: "expired" });
        if (!ok || body === null) return yield* failure("download", reasonOf(response));
        const [version, bytes, sha256] = [headers.get("etag"), headers.get(sizeHeader), headers.get(digestHeader)];
        const stated = bytes === null ? {} : { size: Number(bytes) };
        const from = status === 206 && resume !== undefined ? resume.from : 0;
        const content = Stream.fromReadableStream({ evaluate: () => body, onError: () => away("download") }).pipe(bounded({ maxBytes, attachment, from, ...stated }));
        return { from, content, ...stated, ...(version === null ? {} : { version }), ...(sha256 === null ? {} : { sha256 }) };
      });
      return whileOpen(() => away("download"), answered);
    };

    const ChatSeen = Schema.Struct({ chat: Schema.String, kind: Schema.Literals(["channel", "thread", "direct"]), name: Schema.optionalKey(Schema.String), topic: Schema.optionalKey(Schema.String), under: Schema.optionalKey(Schema.Struct({ kind: Schema.Literals(["space", "thread"]), id: Schema.String })), readOnly: Schema.optionalKey(Schema.Literal(true)) });

    yield* Effect.addFinalizer(() => Effect.sync(() => ending.abort()));

    return {
      events: Stream.unwrap(Effect.as(Deferred.succeed(begun, undefined), Stream.fromQueue(events))),
      history,
      post,
      edit: ({ id, thread, messageId, content: { text, mentions = [] } }) => write("/edit", id, thread, { id: messageId, text, mentions }, (accepted) => live({ _tag: "MessageEdited", ...occurred(accepted), thread, messageId, authorId: PersonId.make(person), content: { text, mentions } })),
      delete: ({ id, thread, messageId, authorId, scope }) => write("/delete", id, thread, { id: messageId, scope }, (accepted) => live({ _tag: "MessageDeleted", ...occurred(accepted), thread, messageId, ...(authorId === null ? {} : { authorId }) })),
      fetchMessage: (_, messageId) => Effect.map(read("fetchMessage", Sent, `/message?id=${encodeURIComponent(messageId)}`), (sent) => messageOf(known, sent)),
      download,
      getThread: ({ id }) => Effect.map(read("getThread", ChatSeen, `/chat?id=${encodeURIComponent(id)}`), (chat) => threadOf(known, { _tag: "ChatSeen", ...chat })),
      findPost,
      operations: { list_rooms: { effect: "read", run: () => read("list_rooms", Schema.Json, "/ask?operation=list_rooms") } },
    };
  });

export const chatBridge: Bridge = defineBridge({ capabilities, signIn, connect, state });
