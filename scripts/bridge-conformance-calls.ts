import { Duration, Effect, Fiber, Option } from "effect";
import type { Answered, Downloaded } from "../apps/engine/test/bridge/harness.ts";
import type { Happening } from "../fixtures/chat/happening.ts";
import type { ChatOperation } from "../packages/bridge-sdk/capabilities.ts";
import { HistoryRequestId } from "../packages/bridge-sdk/history.ts";
import { MessageId, PersonId } from "../packages/bridge-sdk/identity.ts";
import { WriteRequestId } from "../packages/bridge-sdk/post.ts";
import { apart, type Asked, besideAFile, fetched, held, isObject, known, lateAfter, outgoing, shared } from "./bridge-conformance-files.ts";
import { withinTurns } from "../fixtures/chat/time.ts";

const text = "An invented text of a call";

export interface Call {
  readonly name: string;
  readonly needs: ChatOperation;
  readonly files?: number;
  readonly prepare?: (asked: Asked) => Effect.Effect<unknown>;
  readonly ask: (asked: Asked, id: string) => Effect.Effect<Answered | Downloaded>;
}

const written = ({ engine, sample }: Asked, id: string) => ({ id: WriteRequestId.make(id), thread: engine.address(sample.chat) });

const played = (happening: (asked: Asked) => Happening) => (asked: Asked) => asked.stage.play(happening(asked));

const named = ({ stage, sample }: Asked, id: string) => stage.play({ _tag: "NextWrite", ends: "accepted", ...(id === "write-1" ? sample.mine : sample.later) });

const changed = ({ sample }: Asked, id: string) => MessageId.make(id === "write-1" ? sample.mine.id : sample.later.id);

const first = ({ sample: { chat, person, one } }: Asked) => ({ chat, id: one.id, at: one.at, from: person, mine: false, text });

export const calls: ReadonlyArray<Call> = [
  {
    name: "history",
    needs: "history",
    prepare: played((asked) => ({ _tag: "HistoryHeld", chat: asked.sample.chat, messages: [first(asked)] })),
    ask: ({ engine, sample }, id) => engine.history({ id: HistoryRequestId.make(id), thread: engine.address(sample.chat), direction: "backward", limit: 1 }),
  },
  { name: "message", needs: "fetchMessage", prepare: played((asked) => ({ _tag: "MessageSent", message: first(asked) })), ask: ({ engine, sample }) => engine.fetchMessage(sample.chat, MessageId.make(sample.one.id)) },
  { name: "thread", needs: "getThread", prepare: played(({ sample }) => ({ _tag: "ChatSeen", chat: sample.chat, kind: "direct" })), ask: ({ engine, sample }) => engine.getThread(sample.chat) },
  { name: "download", needs: "download", prepare: (asked) => Effect.andThen(held(asked, known), shared(asked)), ask: (asked) => fetched(asked) },
  { name: "lookup", needs: "findPost", ask: ({ engine }, id) => engine.findPost(WriteRequestId.make(id)) },
  { name: "post", needs: "post", ask: (asked, id) => asked.engine.post({ ...written(asked, id), content: { text } }) },
  { name: "upload", needs: "post", files: 1, ask: (asked, id) => asked.engine.post({ ...written(asked, id), content: { text: besideAFile(asked, text), files: [outgoing()] } }) },
  { name: "edit", needs: "edit", ask: (asked, id) => asked.engine.edit({ ...written(asked, id), messageId: changed(asked, id), content: { text: `${text} ${id}` } }) },
  { name: "deletion", needs: "delete", ask: (asked, id) => asked.engine.delete({ ...written(asked, id), messageId: changed(asked, id), authorId: PersonId.make(asked.sample.self), isSelf: true, scope: "everyone" }) },
];

export const namedCalls: ReadonlyArray<Call> = calls.map((call) => (call.needs === "post" ? { ...call, ask: (asked, id) => Effect.andThen(named(asked, id), call.ask(asked, id)) } : call));

export const hasAnswered = (answer: Answered | Downloaded) => {
  if ("arrival" in answer) return answer.arrival.stopped === undefined;
  return "json" in answer && !(isObject(answer.json) && ["Rejected", "Unknown"].includes(String(answer.json["_tag"])));
};

export const withPatience = ({ longest }: Asked, asking: Effect.Effect<Answered | Downloaded>) => Effect.map(withinTurns(asking, longest), Option.getOrElse((): Answered => ({ refused: lateAfter(longest) })));

export const stopLimit = Duration.seconds(10);

export const stopped = ({ engine }: Pick<Asked, "engine">, when: string) =>
  Effect.gen(function* () {
    const stopping = yield* apart(engine.stop);
    const ended = yield* withinTurns(Fiber.join(stopping), stopLimit);
    return Option.isSome(ended) ? [] : [`${when}: the connection did not end within ${Duration.toSeconds(stopLimit)} s`];
  }).pipe(Effect.scoped);
