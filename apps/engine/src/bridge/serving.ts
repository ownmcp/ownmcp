import type { BridgeEvent, Change, Connection } from "@ownmcp.dev/bridge-sdk/connect";
import type { HistoryAnswer } from "@ownmcp.dev/bridge-sdk/history";
import { FileStopped, type OutgoingFile } from "@ownmcp.dev/bridge-sdk/media";
import type { WriteOutcome, WriteRequestId } from "@ownmcp.dev/bridge-sdk/post";
import { KeyUnread, type SessionStore, type SessionStoreError } from "@ownmcp.dev/bridge-sdk/session-store";
import type { StateChanges, StateMigration } from "@ownmcp.dev/bridge-sdk/state-format";
import { Cause, Deferred, Duration, Effect, Fiber, FiberSet, Latch, Option, Schema, Semaphore, Stream } from "effect";
import { ChatError } from "effect/chat";
import { type CallFailure, type Offers, type Operation, operations } from "./calls.ts";
import { eventFrames, unwritable } from "./event-frames.ts";
import { decoded, failed, notSent } from "./failures.ts";
import { makeFlow } from "./flow.ts";
import { limits } from "./limits.ts";
import { migrated } from "./migrate.ts";
import { type FromEngine, type FromWorker, packed, unpacked, workerFrame } from "./wire.ts";

type Reply = Extract<FromEngine, { readonly _tag: "Values" | "Names" | "Saved" }>;
type Asked = Extract<FromEngine, { readonly _tag: "Call" }>;
export type Received = Exclude<FromEngine, { readonly _tag: "Start" | "Piece" | "End" | "Answered" | "WaitOver" | "CheckSite" }>;

export type Output = { readonly write: (frame: Uint8Array) => void; readonly sessionFailed: () => never };

const nextTurn = Effect.callback<void>((resume) => {
  let immediate: NodeJS.Immediate | undefined;
  const timer = setTimeout(() => {
    immediate = setImmediate(() => resume(Effect.void));
  }, 0);
  return Effect.sync(() => {
    clearTimeout(timer);
    clearImmediate(immediate);
  });
});

const offersOf = (connection: Connection): Offers => ({
  chat: (["history", "post", "edit", "delete", "fetchMessage", "download", "getThread", "findPost"] as const).filter((operation) => connection[operation] !== undefined),
  own: Object.entries(connection.operations ?? {}).map(([name, { effect }]) => ({ name, effect })),
});

export const makeServing = (platform: string, { write, sessionFailed }: Output) =>
  Effect.gen(function* () {
    const send = (message: FromWorker) => write(workerFrame(message));
    const running = yield* FiberSet.make<void>();
    const calls = new Map<number, Fiber.Fiber<void>>();
    const asks = new Map<number, Deferred.Deferred<Reply, SessionStoreError>>();
    const unconfirmed: number[] = [];
    const noEventWaits = Latch.makeUnsafe(true);
    let freed = Latch.makeUnsafe();
    let seen = 0;
    let lastAsk = 0;
    let lastStream = 0;
    const flow = makeFlow(send);

    const ask = (message: (ask: number) => FromWorker): Effect.Effect<Reply, SessionStoreError> =>
      Effect.suspend(() => {
        const reply = Deferred.makeUnsafe<Reply, SessionStoreError>();
        const number = (lastAsk += 1);
        asks.set(number, reply);
        try {
          send(message(number));
        } catch {
          sessionFailed();
        }
        return Effect.ensuring(Deferred.await(reply), Effect.sync(() => void asks.delete(number)));
      });

    const read = (keys: ReadonlyArray<string>) => Effect.map(ask((number) => ({ _tag: "Read", ask: number, keys })), (reply) => (reply._tag === "Values" ? unpacked(reply) : new Map<string, Uint8Array>()));

    const names = (prefix: string) => Effect.map(ask((number) => ({ _tag: "List", ask: number, prefix })), (reply) => (reply._tag === "Names" ? reply.names : []));

    const oneAtATime = yield* Semaphore.make(1);

    const save = (set: ReadonlyMap<string, Uint8Array>, remove: ReadonlyArray<string>) =>
      ask((number) => {
        return { _tag: "Save", ask: number, ...packed(set), remove };
      });

    const store: SessionStore = {
      get: (key) => Effect.map(read([key]), (held) => Option.fromUndefinedOr(held.get(key))),
      keys: names,
      transact: (reads, merge) =>
        oneAtATime.withPermit(
          Effect.gen(function* () {
            const { set = new Map<string, Uint8Array>(), remove = [], result } = merge(yield* read(reads));
            const known = new Set(reads);
            const unread = [...set.keys(), ...remove].find((key) => !known.has(key));
            if (unread !== undefined) return yield* new KeyUnread({ key: unread });
            if (set.size + remove.length > 0) yield* save(set, remove);
            return result;
          }),
        ),
    };

    const hasRoom = (size: number) => unconfirmed.length === 0 || (unconfirmed.length < limits.eventsAtOnce && unconfirmed.reduce((sum, each) => sum + each, size) <= limits.eventBytes);

    const roomFor = (size: number): Effect.Effect<void> => Effect.suspend(() => (hasRoom(size) ? Effect.void : Effect.andThen(freed.await, roomFor(size))));

    const oneEventWaits = yield* Semaphore.make(1);

    const leaves = (frame: Uint8Array) =>
      Effect.suspend(() => {
        seen += 1;
        noEventWaits.closeUnsafe();
        const leave = Effect.sync(() => {
          unconfirmed.push(frame.length);
          write(frame);
        });
        return Effect.ensuring(Effect.andThen(roomFor(frame.length), leave), Effect.sync(() => void noEventWaits.openUnsafe()));
      }).pipe(oneEventWaits.withPermit);

    const report = (event: BridgeEvent): Effect.Effect<void> =>
      Effect.suspend(() => {
        const frames = eventFrames(event);
        if (event._tag !== "Health") return Effect.forEach(frames, leaves, { discard: true });
        seen += 1;
        return Effect.sync(() => frames.forEach(write));
      });

    const eventsSent = (left = limits.settleMillis): Effect.Effect<void> =>
      Effect.flatMap(noEventWaits.await, () => {
        const [before, from] = [seen, performance.now()];
        return Effect.flatMap(Effect.andThen(nextTurn, nextTurn), () => {
          const rest = left - (performance.now() - from);
          return (seen === before && noEventWaits.isOpen()) || rest <= 0 ? Effect.void : eventsSent(rest);
        });
      });

    const failure = (op: string, reason: ChatError.ChatErrorReason) => failed(platform, op, reason);
    const unreadable = (op: string) => failure(op, new ChatError.InvalidResponse({}));

    const answered = ({ call, operation }: Asked, outcome: Effect.Effect<Schema.Json, CallFailure>) => {
      const refused = (failure: CallFailure) => Effect.sync(() => send({ _tag: "Refusal", call, failure }));
      return Effect.matchCauseEffect(outcome, {
        onSuccess: (answer) => Effect.andThen(eventsSent(), Effect.catchDefect(Effect.sync(() => send({ _tag: "Answer", call, answer })), () => refused(unreadable(operation)))),
        onFailure: (cause) => Effect.andThen(eventsSent(), refused(Option.getOrElse(Cause.findErrorOption(cause), () => unreadable(operation)))),
      });
    };

    const inputOf = <Input>(asked: Asked, { input }: Pick<Operation<Input, unknown>, "input">) => Effect.mapError(decoded(input, asked.input), () => failure(asked.operation, new ChatError.InvalidRequest({})));

    const jsonOf = <Output>(op: string, { output }: Pick<Operation<never, Output>, "output">, value: Output) => Effect.mapError(Effect.fromResult(Schema.encodeResult(output)(value)), () => unreadable(op));

    const reading = <Input, Output, R>(asked: Asked, operation: Operation<Input, Output>, use: ((input: Input) => Effect.Effect<Output, CallFailure, R>) | undefined): Effect.Effect<Schema.Json, CallFailure, R> =>
      Effect.gen(function* () {
        const { operation: op } = asked;
        const input = yield* inputOf(asked, operation);
        if (use === undefined) return yield* failure(op, new ChatError.InvalidRequest({}));
        const value = yield* use(input);
        return yield* jsonOf(op, operation, value);
      });

    const withoutLostRows = (answer: HistoryAnswer) =>
      Effect.gen(function* () {
        if (answer._tag !== "Page") return answer;
        const created = answer.rows.map((message): Extract<Change, { readonly _tag: "MessageCreated" }> => ({ _tag: "MessageCreated", message }));
        const lost = unwritable("history", created);
        yield* Effect.forEach(lost.values(), report, { discard: true });
        return { ...answer, rows: created.filter((change) => !lost.has(change)).map(({ message }) => message) };
      });

    const writing = <Input extends { readonly id: WriteRequestId }>(asked: Asked, operation: Operation<Input, WriteOutcome>, use: ((input: Input) => Effect.Effect<WriteOutcome>) | undefined): Effect.Effect<Schema.Json, CallFailure> =>
      Effect.gen(function* () {
        const input = yield* inputOf(asked, operation);
        if (use === undefined) return yield* jsonOf(asked.operation, operation, notSent(input.id));
        return yield* jsonOf(asked.operation, operation, yield* use(input));
      });

    const fileOf = (call: number, file: number, named: Omit<OutgoingFile, "content">): OutgoingFile => ({
      ...named,
      content: Stream.unwrap(
        Effect.gen(function* () {
          const stream = (lastStream += 1);
          const content = yield* flow.take(stream);
          send({ _tag: "Open", stream, call, file });
          return Stream.mapError(content, () => new FileStopped());
        }),
      ),
    });

    const downloading = (asked: Asked, connection: Connection) =>
      Effect.scoped(
        Effect.gen(function* () {
          const input = yield* inputOf(asked, operations.download);
          if (connection.download === undefined) return yield* failure("download", new ChatError.InvalidRequest({}));
          const { content, ...head } = yield* connection.download(input);
          const answer = yield* jsonOf("download", operations.download, head);
          yield* answered(asked, Effect.succeed(answer));
          yield* flow.give(asked.call, content, unreadable("download"));
        }),
      ).pipe(Effect.catchCause((cause) => answered(asked, Effect.failCause(cause))));

    const served = (asked: Asked, connection: Connection): Effect.Effect<void> => {
      const { fetchMessage, history, post } = connection;
      switch (asked.operation) {
        case "history":
          return answered(asked, reading(asked, operations.history, history && ((request) => Effect.flatMap(history(request), withoutLostRows))));
        case "post":
          return answered(asked, writing(asked, operations.post, post && (({ content: { files, ...content }, ...request }) => post({ ...request, content: { ...content, ...(files === undefined ? {} : { files: files.map((file, index) => fileOf(asked.call, index, file)) }) } }))));
        case "edit":
          return answered(asked, writing(asked, operations.edit, connection.edit));
        case "delete":
          return answered(asked, writing(asked, operations.delete, connection.delete));
        case "fetchMessage":
          return answered(asked, reading(asked, operations.fetchMessage, fetchMessage && (({ thread, messageId }) => fetchMessage(thread, messageId))));
        case "getThread":
          return answered(asked, reading(asked, operations.getThread, connection.getThread));
        case "findPost":
          return answered(asked, reading(asked, operations.findPost, connection.findPost));
        case "download":
          return downloading(asked, connection);
        case "ownRead":
          return answered(asked, reading(asked, operations.ownRead, ({ name, input }) => {
            const own = connection.operations?.[name];
            return own?.effect === "read" ? own.run(input) : Effect.fail(failure(name, new ChatError.InvalidRequest({})));
          }));
        case "ownWrite":
          return answered(asked, writing(asked, operations.ownWrite, ({ name, input, id }) => {
            const own = connection.operations?.[name];
            return own?.effect === "write" ? own.run(input, id) : Effect.succeed(notSent(id));
          }));
      }
    };

    let open: Connection | undefined;

    const replied = (number: number, reply: Effect.Effect<Reply, SessionStoreError>) =>
      Effect.sync(() => {
        const waiting = asks.get(number);
        if (waiting !== undefined) Deferred.doneUnsafe(waiting, reply);
      });

    const convert = (state: StateChanges | undefined, steps: ReadonlyArray<StateMigration>) =>
      Effect.gen(function* () {
        const next = migrated(state, steps, yield* read(yield* names("")));
        if (next === undefined) return false;
        yield* ask((number) => ({ _tag: "Convert", ask: number, ...packed(next) }));
        return true;
      });

    return {
      store,
      convert,
      serve: (connection: Connection): Effect.Effect<void, CallFailure> =>
        Effect.gen(function* () {
          open = connection;
          send({ _tag: "Ready", offers: offersOf(connection) });
          yield* Stream.runForEach(connection.events, report);
        }),
      lastAnswers: Effect.asVoid(Effect.timeoutOption(FiberSet.awaitEmpty(running), Duration.millis(limits.lastAnswersMillis))),
      receive: (frame: Received): Effect.Effect<void> => {
        switch (frame._tag) {
          case "Call":
            return Effect.suspend(() => {
              const connection = open;
              if (connection === undefined) return Effect.void;
              const { call } = frame;
              return Effect.map(FiberSet.run(running, Effect.ensuring(served(frame, connection), Effect.sync(() => void calls.delete(call)))), (fiber) => void calls.set(call, fiber));
            });
          case "Cancel":
            return Effect.suspend(() => {
              const fiber = calls.get(frame.call);
              return fiber === undefined ? Effect.void : Effect.asVoid(Effect.forkDetach(Fiber.interrupt(fiber)));
            });
          case "Confirm":
            return Effect.sync(() => {
              unconfirmed.shift();
              const former = freed;
              freed = Latch.makeUnsafe();
              former.openUnsafe();
            });
          case "Refused":
            return replied(frame.ask, Effect.fail(frame.failure));
          case "Values":
          case "Names":
          case "Saved":
            return replied(frame.ask, Effect.succeed(frame));
          default:
            return flow.receive(frame);
        }
      },
    };
  });

export type Serving = Effect.Success<ReturnType<typeof makeServing>>;
