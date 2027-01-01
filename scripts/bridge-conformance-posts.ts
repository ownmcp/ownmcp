import { Effect, Option } from "effect";
import type { Answered } from "../apps/engine/test/bridge/harness.ts";
import { isSame, toldIn } from "../apps/engine/test/bridge/own-writes.ts";
import { turnsOf, withinTurns } from "../fixtures/chat/time.ts";
import { MessageId } from "../packages/bridge-sdk/identity.ts";
import { WriteRequestId } from "../packages/bridge-sdk/post.ts";
import { type Asked, isSoon, judged, lateAfter, type NamedProbe, wrongCount, wrongOutcome } from "./bridge-conformance-files.ts";

const postsAtOnce = (asked: Asked) =>
  Effect.gen(function* () {
    const { engine, stage, sample, longest, resendWatch } = asked;
    const texts = new Map([["write-1", "The first invented text"], ["write-2", "The second invented text"]]);
    yield* stage.playUnnamed({ _tag: "NextWrite", ends: "accepted", ...sample.mine });
    const answers = yield* Effect.forEach(texts, ([id, own]) => Effect.map(withinTurns(engine.post({ id: WriteRequestId.make(id), thread: engine.address(sample.chat), content: { text: own } }), longest), (answer) => [id, Option.getOrElse(answer, (): Answered => ({ refused: lateAfter(longest) }))] as const), { concurrency: "unbounded" });
    yield* turnsOf(resendWatch);
    const last = stage.lastWrite()?.text;
    for (const [id, own] of texts) if (own !== last) stage.nameWrite(id, sample.mine);
    const named = toldIn(engine).flatMap(({ event, change }) => {
      if (event._tag === "PostLinked") return [{ id: event.posted.id, own: texts.get(event.request) }];
      return change?._tag === "MessageCreated" && "text" in change.message ? [{ id: change.message.id, own: change.message.text }] : [];
    });
    const first = named.filter(({ id }) => isSame(engine, "message", sample.mine.id, id));
    return judged([
      ...answers.flatMap(([id, answer]) => wrongOutcome(answer, `${id}, one of two posts at once`, "Submitted")),
      ...wrongCount(asked, 2, "two posts at once"),
      ...(first.length > 0 ? [] : [`two posts at once: no event names the message ${sample.mine.id} of the first one`]),
      ...first.filter(({ own }) => own === last).map(({ id }) => `two posts at once: the bridge told the message ${id} for the post "${last}", and the service gave it to the other one`),
    ]);
  });

const editsAtOnce = (asked: Asked) =>
  Effect.gen(function* () {
    const { engine, sample, longest, resendWatch } = asked;
    if (engine.lacking().includes("edit")) return judged([]);
    const answers = yield* Effect.forEach(
      [["write-1", sample.mine.id], ["write-2", sample.later.id]] as const,
      ([id, message]) => withinTurns(engine.edit({ id: WriteRequestId.make(id), thread: engine.address(sample.chat), messageId: MessageId.make(message), content: { text: `The corrected text of ${id}` } }), longest),
      { concurrency: "unbounded" },
    );
    yield* turnsOf(resendWatch);
    return judged([...answers.flatMap((answer) => wrongOutcome(Option.getOrElse(answer, (): Answered => ({ refused: lateAfter(longest) })), "one of two edits at once", "Submitted")), ...wrongCount(asked, 2, "two edits at once")]);
  });

const inTwoChats = (asked: Asked) =>
  Effect.gen(function* () {
    const { engine, stage, sample, longest, resendWatch, offers } = asked;
    const { chat, person, other, secondChat = other, one, two, mine, later } = sample;
    const sent = [{ chat, from: person, ...one }, { chat: secondChat, from: other, ...two }];
    yield* Effect.forEach(sent, (message) => stage.play({ _tag: "MessageSent", message: { ...message, mine: false, text: "An invented text in its chat" } }));
    const isTold = (id: string) => toldIn(engine).some(({ change }) => change?._tag === "MessageCreated" && isSame(engine, "message", id, change.message.id));
    yield* isSoon(() => sent.every(({ id }) => isTold(id)), longest);
    const own = (["post", "edit"] as const).filter((operation) => offers({ needs: operation }) && !engine.lacking().includes(operation)).flatMap((operation) => [{ operation, to: chat, message: mine }, { operation, to: secondChat, message: later }]);
    const answers = yield* Effect.forEach(own, ({ operation, to, message }, index) =>
      Effect.gen(function* () {
        const request = { id: WriteRequestId.make(`write-${index + 1}`), thread: engine.address(to), content: { text: `The invented text ${index + 1}` } };
        yield* stage.play({ _tag: "NextWrite", ends: "accepted", ...(operation === "post" ? message : {}) });
        const answer = yield* withinTurns(operation === "post" ? engine.post(request) : engine.edit({ ...request, messageId: MessageId.make(message.id) }), longest);
        const held = stage.lastWrite();
        const [reached, right] = [held, { ...request, chat: to, text: request.content.text }].map((write) => JSON.stringify({ chat: write?.chat, text: write?.text }));
        return [
          ...wrongOutcome(Option.getOrElse(answer, (): Answered => ({ refused: lateAfter(longest) })), `the ${operation} in the chat ${to}`, "Submitted"),
          ...(reached === right ? [] : [`the ${operation} in the chat ${to}: the service holds ${reached}, and only ${right} is right`]),
        ];
      }),
    );
    yield* turnsOf(resendWatch);
    return judged([...wrongCount(asked, own.length, "two chats at once"), ...sent.filter(({ id }) => !isTold(id)).map(({ id }) => `two chats at once: no MessageCreated of ${id} arrived`), ...answers.flat()]);
  });

const mentioning = (operation: "post" | "edit") => (asked: Asked) =>
  Effect.gen(function* () {
    const { engine, stage, sample, longest, isWithout } = asked;
    if (isWithout("mentions")) return judged([], ["the candidate is without mentions"]);
    if (engine.lacking().includes(operation)) return judged([]);
    const request = { id: WriteRequestId.make("write-1"), thread: engine.address(sample.chat), content: { text: "An invented text for @invented", mentions: [{ kind: "user", id: sample.person, start: 21, end: 30, isSelf: false }] } } as const;
    yield* stage.play({ _tag: "NextWrite", ends: "accepted", ...(operation === "post" ? sample.later : {}) });
    const answer = yield* withinTurns(operation === "post" ? engine.post(request) : engine.edit({ ...request, messageId: MessageId.make(sample.mine.id) }), longest);
    return judged(wrongOutcome(Option.getOrElse(answer, (): Answered => ({ refused: lateAfter(longest) })), `the ${operation} with a mention`, "Submitted"));
  });

export const writeProbes: ReadonlyArray<NamedProbe> = [
  { name: "two-posts-at-once", needs: "post", probe: postsAtOnce },
  { name: "two-edits-at-once", needs: "edit", probe: editsAtOnce },
  { name: "events-in-two-chats", brings: "MessageCreated", probe: inTwoChats },
  { name: "post-with-a-mention", needs: "post", probe: mentioning("post") },
  { name: "edit-with-a-mention", needs: "edit", probe: mentioning("edit") },
];
