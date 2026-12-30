import type { BridgeEvent, BridgeFailure, Connection, ReadOperation, WriteOperation } from "@ownmcp.dev/bridge-sdk/connect";
import { type Download, DownloadStopped, FileStopped, type OutgoingFile } from "@ownmcp.dev/bridge-sdk/media";
import type { WriteOutcome, WriteRequestId } from "@ownmcp.dev/bridge-sdk/post";
import { WriterRetired } from "@ownmcp.dev/bridge-sdk/session-store";
import type { StateMigration } from "@ownmcp.dev/bridge-sdk/state-format";
import { Cause, Data, Deferred, Effect, Fiber, Queue, Schema, Stream } from "effect";
import { ChatError } from "effect/chat";
import { type CallFailure, type Offers, type Operation, type OperationName, operations } from "./calls.ts";
import { decoded, failed, notSent, uncertain } from "./failures.ts";
import { makeFlow } from "./flow.ts";
import { limits } from "./limits.ts";
import type { SessionKeeper } from "./session.ts";
import { engineFrame, type FromEngine, type FromWorker, packed, unpacked } from "./wire.ts";

export type BridgeCalls = Omit<Connection, "events">;
export type Health = Extract<BridgeEvent, { readonly _tag: "Health" }>;
export type BridgeNews = Exclude<BridgeEvent, Health>;
export type Parcel = () => Uint8Array | undefined;
export type Sent = Exclude<FromWorker, { readonly _tag: "Ready" | "Ended" | "Failed" | "Offer" | "Withdrawn" | "Proven" | "Unproven" | "Site" }>;

export type RemoteOptions = {
  readonly platform: string;
  readonly keeper: SessionKeeper;
  readonly steps: ReadonlyArray<StateMigration>;
  readonly hears: (health: Health) => void;
  readonly refused: () => void;
  readonly takes: (news: BridgeNews) => Effect.Effect<void>;
};

class Lost extends Data.TaggedError("Lost")<{}> {}

type Waiting = { readonly answer: Deferred.Deferred<Schema.Json, CallFailure | Lost>; readonly files: ReadonlyArray<OutgoingFile>; readonly size: number; hasLeft: boolean; isAnswered: boolean };
type Reply = Extract<FromWorker, { readonly _tag: "Answer" | "Refusal" | "Event" }>;
type Question = Extract<FromWorker, { readonly _tag: "Read" | "List" | "Save" | "Convert" }>;

const envelopeBytes = 1024;

const isBridgeFailure = (failure: CallFailure): failure is BridgeFailure => !(failure instanceof DownloadStopped || failure instanceof FileStopped);

export const makeRemote = ({ platform, keeper, steps, hears, refused, takes }: RemoteOptions, post: (parcel: Parcel) => void, sessionFailed: Effect.Effect<void>) =>
  Effect.gen(function* () {
    const scope = yield* Effect.scope;
    const replies = yield* Queue.unbounded<Reply, Cause.Done>();
    const questions = yield* Queue.unbounded<Question, Cause.Done>();
    const calls = new Map<number, Waiting>();
    let lastCall = 0;
    let bytes = 0;
    let isOver = false;
    let isEnding = false;
    const retired = Deferred.makeUnsafe<void>();
    const isRetired = () => Deferred.isDoneUnsafe(retired);
    const send = (message: FromEngine) => post(() => engineFrame(message));
    const flow = makeFlow(send);

    const isFull = () => calls.size >= limits.callsAtOnce || bytes >= limits.callBytes;

    const withdrawn = (call: number) => {
      const waiting = calls.get(call);
      if (waiting === undefined) return;
      calls.delete(call);
      bytes -= waiting.size;
      if (waiting.hasLeft && !waiting.isAnswered) send({ _tag: "Cancel", call });
    };

    const entered = (operation: OperationName, input: Schema.Json, files: ReadonlyArray<OutgoingFile> = []) =>
      Effect.map(
        Effect.acquireRelease(
          Effect.sync(() => {
            const call = (lastCall += 1);
            const size = Buffer.byteLength(JSON.stringify(input));
            const waiting: Waiting = { answer: Deferred.makeUnsafe(), files, size, hasLeft: false, isAnswered: false };
            if (isOver || isEnding || isFull() || size > limits.messageBytes - envelopeBytes) {
              Deferred.doneUnsafe(waiting.answer, Effect.fail(new Lost()));
              return { call, waiting };
            }
            calls.set(call, waiting);
            bytes += size;
            post(() => {
              if (!calls.has(call)) return undefined;
              waiting.hasLeft = true;
              return engineFrame({ _tag: "Call", call, operation, input });
            });
            return { call, waiting };
          }),
          ({ call }) => Effect.sync(() => withdrawn(call)),
        ),
        ({ call, waiting }) => ({ call, waiting }),
      );

    const lost = (op: string) => failed(platform, op, new ChatError.Transport({ retry: "retry" }));

    const jsonOf = <Input>({ input }: Pick<Operation<Input, unknown>, "input">, value: Input) => Effect.orDie(Effect.fromResult(Schema.encodeResult(input)(value)));

    const answerTo = <Output>(op: string, { output }: Pick<Operation<never, Output>, "output">, { answer }: Waiting): Effect.Effect<Output, CallFailure> =>
      Effect.flatMap(Deferred.await(answer), (json) => decoded(output, json)).pipe(Effect.catchTag(["Lost", "SchemaError"], () => Effect.fail(lost(op))));

    const asked = <Input, Output>(operation: OperationName, schemas: Operation<Input, Output>, value: Input, op: string = operation): Effect.Effect<Output, BridgeFailure> =>
      Effect.scoped(
        Effect.gen(function* () {
          const { waiting } = yield* entered(operation, yield* jsonOf(schemas, value));
          return yield* answerTo(op, schemas, waiting);
        }),
      ).pipe(Effect.catch((failure) => Effect.fail(isBridgeFailure(failure) ? failure : lost(op))));

    const written = <Input extends { readonly id: WriteRequestId }>(operation: OperationName, schemas: Operation<Input, WriteOutcome>, value: Input, files?: ReadonlyArray<OutgoingFile>): Effect.Effect<WriteOutcome> =>
      Effect.scoped(
        Effect.gen(function* () {
          const { waiting } = yield* entered(operation, yield* jsonOf(schemas, value), files);
          return yield* Effect.catch(answerTo(operation, schemas, waiting), () => Effect.succeed(waiting.hasLeft ? uncertain(value.id) : notSent(value.id)));
        }),
      );

    const download: NonNullable<Connection["download"]> = (request) =>
      Effect.gen(function* () {
        const { call, waiting } = yield* entered("download", yield* jsonOf(operations.download, request));
        const content = yield* flow.take(call);
        const head: Omit<Download, "content"> = yield* answerTo("download", operations.download, waiting);
        return { ...head, content };
      }).pipe(Effect.catch((failure) => Effect.fail(isDownloadFailure(failure) ? failure : lost("download"))), Effect.map(({ content, ...head }) => ({ ...head, content: Stream.mapError(content, (failure) => (isDownloadFailure(failure) ? failure : lost("download"))) })));

    const own = ({ name, effect }: Offers["own"][number]): ReadOperation | WriteOperation =>
      effect === "read" ? { effect, run: (input) => asked("ownRead", operations.ownRead, { name, input }, name) } : { effect, run: (input, id) => written("ownWrite", operations.ownWrite, { name, input, id }) };

    const chat: Required<Omit<BridgeCalls, "operations">> = {
      history: (request) => asked("history", operations.history, request),
      post: (request) => {
        const { files = [], ...content } = request.content;
        const named = files.map(({ name, contentType, size, sha256 }) => ({ name, contentType, size, sha256 }));
        return written("post", operations.post, { ...request, content: { ...content, ...(files.length === 0 ? {} : { files: named }) } }, files);
      },
      edit: (request) => written("edit", operations.edit, request),
      delete: (request) => written("delete", operations.delete, request),
      fetchMessage: (thread, messageId) => asked("fetchMessage", operations.fetchMessage, { thread, messageId }),
      download,
      getThread: (thread) => asked("getThread", operations.getThread, thread),
      findPost: (id) => asked("findPost", operations.findPost, id),
    };

    const connectionOf = ({ chat: offered, own: named }: Offers): BridgeCalls => ({
      ...Object.fromEntries(Object.entries(chat).filter(([name]) => offered.some((operation) => operation === name))),
      operations: Object.fromEntries(named.map((offer) => [offer.name, own(offer)])),
    });

    const settled = (call: number, outcome: Effect.Effect<Schema.Json, CallFailure>) =>
      Effect.sync(() => {
        const waiting = calls.get(call);
        if (waiting === undefined) return;
        waiting.isAnswered = true;
        Deferred.doneUnsafe(waiting.answer, outcome);
      });

    const replying = Effect.gen(function* () {
      for (;;) {
        const reply = yield* Queue.take(replies);
        if (reply._tag === "Answer") yield* settled(reply.call, Effect.succeed(reply.answer));
        else if (reply._tag === "Refusal") yield* settled(reply.call, Effect.fail(reply.failure));
        else if (reply.event._tag !== "Health") {
          yield* Effect.catchCause(takes(reply.event), () => Effect.void);
          send({ _tag: "Confirm" });
        }
      }
    }).pipe(Effect.ignore);

    const answerOf = (question: Question) => {
      const { ask } = question;
      switch (question._tag) {
        case "Read":
          return Effect.map(keeper.read(question.keys), (values): FromEngine => ({ _tag: "Values", ask, ...packed(values) }));
        case "List":
          return Effect.map(keeper.names(question.prefix), (names): FromEngine => ({ _tag: "Names", ask, names }));
        case "Save":
          return Effect.map(keeper.save({ set: unpacked(question), remove: question.remove }, () => !isRetired()), (): FromEngine => ({ _tag: "Saved", ask }));
        case "Convert":
          return Effect.map(keeper.replace(steps, unpacked(question), () => !isRetired()), (): FromEngine => ({ _tag: "Saved", ask }));
      }
    };

    const keeping = Effect.gen(function* () {
      for (;;) {
        const question = yield* Queue.take(questions);
        const { ask } = question;
        const reply = isRetired() ? Effect.fail(new WriterRetired()) : answerOf(question);
        const frame = engineFrame(yield* Effect.catch(reply, (failure) => Effect.succeed<FromEngine>({ _tag: "Refused", ask, failure })));
        post(() => frame);
      }
    }).pipe(Effect.ignore, Effect.catchCause((cause) => (Cause.hasInterruptsOnly(cause) ? Effect.interrupt : sessionFailed)));

    const working = [yield* Effect.forkScoped(replying), yield* Effect.forkScoped(keeping)];

    return {
      connectionOf,
      isFull,
      receive: (frame: Sent): Effect.Effect<void> =>
        Effect.suspend(() => {
          switch (frame._tag) {
            case "Event":
              if (frame.event._tag === "Health") hears(frame.event);
              else Queue.offerUnsafe(replies, frame);
              return Effect.void;
            case "PeerRefused":
              refused();
              return Effect.void;
            case "Answer":
            case "Refusal":
              Queue.offerUnsafe(replies, frame);
              return Effect.void;
            case "Read":
            case "List":
            case "Save":
            case "Convert":
              Queue.offerUnsafe(questions, frame);
              return Effect.void;
            case "Open": {
              const file = calls.get(frame.call)?.files[frame.file];
              return Effect.asVoid(Effect.forkIn(flow.give(frame.stream, file?.content ?? Stream.fail(new FileStopped()), new FileStopped()), scope));
            }
            default:
              return flow.receive(frame);
          }
        }),
      refuse: Effect.sync(() => {
        isEnding = true;
      }),
      drained: Effect.raceFirst(Deferred.await(retired), Queue.end(replies).pipe(Effect.andThen(Queue.end(questions)), Effect.andThen(Fiber.awaitAll(working)))),
      retire: Effect.asVoid(Deferred.succeed(retired, undefined)),
      lose: Effect.sync(() => {
        isOver = true;
        flow.lose(lost("download"));
        for (const { answer } of calls.values()) Deferred.doneUnsafe(answer, Effect.fail(new Lost()));
      }),
    };
  });

export type Remote = Effect.Success<ReturnType<typeof makeRemote>>;

const isDownloadFailure = (failure: CallFailure): failure is BridgeFailure | DownloadStopped => !(failure instanceof FileStopped);
