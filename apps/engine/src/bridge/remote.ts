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
import type { Intake, IntakeRefused } from "./intake-commit.ts";
import { limits } from "./limits.ts";
import type { SessionKeeper } from "./session.ts";
import { engineFrame, type FromEngine, type FromWorker, packed, unpacked } from "./wire.ts";

export type BridgeCalls = Omit<Connection, "events">;
export type Health = Extract<BridgeEvent, { readonly _tag: "Health" }>;
export type Parcel = () => Uint8Array | undefined;
export type Sent = Exclude<FromWorker, { readonly _tag: "Ready" | "Ended" | "Failed" | "Offer" | "Withdrawn" | "Proven" | "Unproven" | "Site" }>;

export type RemoteOptions = {
  readonly platform: string;
  readonly keeper: SessionKeeper;
  readonly steps: ReadonlyArray<StateMigration>;
  readonly hears: (health: Health) => void;
  readonly intake: Intake;
};

class Lost extends Data.TaggedError("Lost")<{}> {}

type Settled<Output> = Effect.Effect<Output, CallFailure | Lost>;
type Waiting = { readonly settle: (outcome: Effect.Effect<Schema.Json, CallFailure>) => Effect.Effect<void, IntakeRefused>; readonly lose: () => void; readonly givenUp: Effect.Effect<void>; readonly files: ReadonlyArray<OutgoingFile>; readonly size: number; hasLeft: boolean; isAnswered: boolean };
type Kept<Output> = { readonly before: Effect.Effect<void, IntakeRefused>; readonly after: (output: Output) => Effect.Effect<Output, CallFailure | IntakeRefused>; readonly givenUp: Effect.Effect<void>; readonly notes: (output: Output) => Effect.Effect<void, IntakeRefused> };
type Reply = Extract<FromWorker, { readonly _tag: "Answer" | "Refusal" | "Event" }>;
type Question = Extract<FromWorker, { readonly _tag: "Read" | "List" | "Save" | "Convert" }>;

const envelopeBytes = 1024;

const isBridgeFailure = (failure: CallFailure): failure is BridgeFailure => !(failure instanceof DownloadStopped || failure instanceof FileStopped);

export const makeRemote = ({ platform, keeper, steps, hears, intake }: RemoteOptions, post: (parcel: Parcel) => void, sessionFailed: Effect.Effect<void>, intakeFailed: Effect.Effect<void>) =>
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
    const isCurrent = () => !isRetired();
    const send = (message: FromEngine) => post(() => engineFrame(message));
    const flow = makeFlow(send);

    const isFull = () => calls.size >= limits.callsAtOnce || bytes >= limits.callBytes;

    const withdrawn = (call: number) =>
      Effect.suspend(() => {
        const waiting = calls.get(call);
        if (waiting === undefined) return Effect.void;
        calls.delete(call);
        bytes -= waiting.size;
        if (waiting.isAnswered) return Effect.void;
        if (waiting.hasLeft) send({ _tag: "Cancel", call });
        return waiting.givenUp;
      });

    const lost = (op: string) => failed(platform, op, new ChatError.Transport({ retry: "retry" }));

    const entered = <Input, Output>(operation: OperationName, { input, output }: Operation<Input, Output>, value: Input, files: ReadonlyArray<OutgoingFile> = [], { before = Effect.void, after = Effect.succeed, givenUp = Effect.void, notes = () => Effect.void }: Partial<Kept<Output>> = {}) =>
      Effect.gen(function* () {
        const json = yield* Effect.orDie(Effect.fromResult(Schema.encodeResult(input)(value)));
        const size = Buffer.byteLength(JSON.stringify(json));
        const answer = Deferred.makeUnsafe<Output, CallFailure | Lost>();
        const lose = () => void Deferred.doneUnsafe(answer, Effect.fail(new Lost()));
        const given = (outcome: Effect.Effect<Schema.Json, CallFailure>): Effect.Effect<Output, CallFailure | IntakeRefused | Lost> =>
          Effect.flatMap(outcome, (held) => Effect.mapError(decoded(output, held), () => new Lost())).pipe(
            Effect.tapError(() => givenUp),
            Effect.flatMap(after),
          );
        const settle: Waiting["settle"] = (outcome) =>
          Effect.matchEffect(given(outcome), {
            onSuccess: (shown) => Effect.ensuring(notes(shown), Deferred.succeed(answer, shown)),
            onFailure: (failure) => (failure._tag === "IntakeRefused" ? Effect.fail(failure) : Effect.asVoid(Deferred.fail(answer, failure))),
          });
        const waiting: Waiting = { settle, lose, givenUp, files, size, hasLeft: false, isAnswered: false };
        const call = yield* Effect.acquireRelease(
          Effect.sync(() => {
            const number = (lastCall += 1);
            if (isOver || isEnding || isFull() || size > limits.messageBytes - envelopeBytes) lose();
            else {
              calls.set(number, waiting);
              bytes += size;
            }
            return number;
          }),
          withdrawn,
        );
        if (calls.has(call)) {
          const leave = () =>
            post(() => {
              if (!calls.has(call)) return undefined;
              waiting.hasLeft = true;
              return engineFrame({ _tag: "Call", call, operation, input: json });
            });
          yield* Effect.match(before, { onFailure: lose, onSuccess: leave });
        }
        return { call, waiting, answer: Deferred.await(answer) };
      });

    const answerTo = <Output>(op: string, answer: Settled<Output>): Effect.Effect<Output, CallFailure> => Effect.catchTag(answer, "Lost", () => Effect.fail(lost(op)));

    const asked = <Input, Output>(operation: OperationName, schemas: Operation<Input, Output>, value: Input, op: string = operation, kept?: Partial<Kept<Output>>): Effect.Effect<Output, BridgeFailure> =>
      Effect.scoped(Effect.flatMap(entered(operation, schemas, value, [], kept), ({ answer }) => answerTo(op, answer))).pipe(Effect.catch((failure) => Effect.fail(isBridgeFailure(failure) ? failure : lost(op))));

    const written = <Input extends { readonly id: WriteRequestId }>(operation: OperationName, schemas: Operation<Input, WriteOutcome>, value: Input, files?: ReadonlyArray<OutgoingFile>, kept: Partial<Kept<WriteOutcome>> = {}): Effect.Effect<WriteOutcome> =>
      Effect.scoped(
        Effect.gen(function* () {
          const { waiting, answer } = yield* entered(operation, schemas, value, files, kept);
          return yield* Effect.catch(answer, () => {
            if (waiting.hasLeft) return Effect.succeed(uncertain(value.id));
            const outcome = notSent(value.id);
            return Effect.as(Effect.ignore(kept.notes?.(outcome) ?? Effect.void), outcome);
          });
        }),
      );

    const download: NonNullable<Connection["download"]> = (request) =>
      Effect.gen(function* () {
        const { call, answer } = yield* entered("download", operations.download, request);
        const content = yield* flow.take(call);
        const head: Omit<Download, "content"> = yield* answerTo("download", answer);
        return { ...head, content };
      }).pipe(Effect.catch((failure) => Effect.fail(isDownloadFailure(failure) ? failure : lost("download"))), Effect.map(({ content, ...head }) => ({ ...head, content: Stream.mapError(content, (failure) => (isDownloadFailure(failure) ? failure : lost("download"))) })));

    const own = ({ name, effect }: Offers["own"][number]): ReadOperation | WriteOperation =>
      effect === "read" ? { effect, run: (input) => asked("ownRead", operations.ownRead, { name, input }, name) } : { effect, run: (input, id) => written("ownWrite", operations.ownWrite, { name, input, id }) };

    const chat: Required<Omit<BridgeCalls, "operations">> = {
      history: (request) =>
        asked("history", operations.history, request, "history", {
          before: intake.asks(request, isCurrent),
          after: (answer) => Effect.flatMap(intake.answers(request, answer, isCurrent), (shown) => (shown === undefined ? Effect.fail(lost("history")) : Effect.succeed(shown))),
          givenUp: Effect.ignore(intake.answers(request, undefined, isCurrent)),
        }),
      post: (request) => {
        const { files = [], ...content } = request.content;
        const named = files.map(({ name, contentType, size, sha256 }) => ({ name, contentType, size, sha256 }));
        return written("post", operations.post, { ...request, content: { ...content, ...(files.length === 0 ? {} : { files: named }) } }, files, {
          before: Effect.tapError(intake.posts(request, isCurrent), () => (isRetired() ? Effect.void : intakeFailed)),
          notes: intake.settles,
        });
      },
      edit: (request) => written("edit", operations.edit, request),
      delete: (request) => written("delete", operations.delete, request),
      fetchMessage: (thread, messageId) =>
        asked("fetchMessage", operations.fetchMessage, { thread, messageId }, "fetchMessage", {
          after: (message) =>
            Effect.matchEffect(intake.shows(message), {
              onSuccess: (shown) => (shown === undefined ? Effect.fail(failed(platform, "fetchMessage", new ChatError.NotFound({}))) : Effect.succeed(shown)),
              onFailure: () => Effect.fail(lost("fetchMessage")),
            }),
        }),
      download,
      getThread: (thread) => asked("getThread", operations.getThread, thread),
      findPost: (id) => asked("findPost", operations.findPost, id, "findPost", { after: (posted) => (posted === null ? Effect.succeed(posted) : Effect.as(intake.found(id, posted, isCurrent), posted)) }),
    };

    const connectionOf = ({ chat: offered, own: named }: Offers): BridgeCalls => ({
      ...Object.fromEntries(Object.entries(chat).filter(([name]) => offered.some((operation) => operation === name))),
      operations: Object.fromEntries(named.map((offer) => [offer.name, own(offer)])),
    });

    const settled = (call: number, outcome: Effect.Effect<Schema.Json, CallFailure>) =>
      Effect.suspend(() => {
        const waiting = calls.get(call);
        if (waiting === undefined) return Effect.void;
        waiting.isAnswered = true;
        return waiting.settle(outcome);
      });

    const handled = (reply: Reply) => {
      if (reply._tag === "Answer") return settled(reply.call, Effect.succeed(reply.answer));
      if (reply._tag === "Refusal") return settled(reply.call, Effect.fail(reply.failure));
      const { event } = reply;
      return event._tag === "Health" ? Effect.void : Effect.andThen(intake.takes(event, isCurrent), Effect.sync(() => send({ _tag: "Confirm" })));
    };

    const failing = (after: Effect.Effect<void>) => Effect.catchCause((cause: Cause.Cause<unknown>) => (Cause.hasInterruptsOnly(cause) ? Effect.interrupt : after));

    const replying = Effect.gen(function* () {
      for (;;) {
        const reply = yield* Queue.take(replies);
        yield* Effect.catchTag(handled(reply), "IntakeRefused", (refused) => (isRetired() ? Effect.void : Effect.fail(refused)));
      }
    }).pipe(Effect.catchTag("IntakeRefused", () => intakeFailed), Effect.ignore, failing(intakeFailed));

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
    }).pipe(Effect.ignore, failing(sessionFailed));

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
        for (const { lose } of calls.values()) lose();
      }),
    };
  });

export type Remote = Effect.Success<ReturnType<typeof makeRemote>>;

const isDownloadFailure = (failure: CallFailure): failure is BridgeFailure | DownloadStopped => !(failure instanceof FileStopped);
