import { Deferred, Duration, Effect, Fiber, Option, Stream } from "effect";
import type { Answered, Downloaded } from "../apps/engine/test/bridge/harness.ts";
import { ChatError } from "../packages/bridge-sdk/index.ts";
import { WriteRequestId } from "../packages/bridge-sdk/post.ts";
import { KeyUnread, WriterRetired } from "../packages/bridge-sdk/session-store.ts";
import { calls, stopped, withPatience } from "./bridge-conformance-calls.ts";
import { apart, type Asked, besideAFile, fetched, held, isDownloading, isObject, isSoon, judged, known, lateAfter, type NamedProbe, outgoing, said, shared, stalled, streamOf, uncounted, wrongCount, wrongOutcome, wrongReason } from "./bridge-conformance-files.ts";
import { turnsOf, withinTurns } from "../fixtures/chat/time.ts";

const text = "An invented text at the end";

const early = Duration.millis(500);

const written = ({ engine, sample }: Asked) => ({ id: WriteRequestId.make("write-1"), thread: engine.address(sample.chat) });

const answerOf = ({ longest }: Asked, writing: Fiber.Fiber<Answered>) => Effect.map(withinTurns(Fiber.join(writing), longest), Option.getOrElse((): Answered => ({ refused: lateAfter(longest) })));

const endsQuietly = (asked: Asked, when: string, next: Effect.Effect<unknown> = Effect.void) =>
  Effect.gen(function* () {
    const { engine, resendWatch } = asked;
    const before = engine.traffic.asked();
    const late = yield* stopped(asked, when);
    yield* next;
    yield* turnsOf(resendWatch);
    const sent = engine.traffic.asked() - before;
    return [...late, ...(sent === 0 ? [] : [`${when}: the bridge called the service ${sent} times after the end began, and only 0 is right`])];
  });

const endsAnUpload = (asked: Asked) =>
  Effect.gen(function* () {
    const { engine, longest } = asked;
    const when = "an end in the second chunk of a file";
    const [reached, going] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()];
    const waiting = Stream.drain(Stream.fromEffect(Effect.andThen(Deferred.succeed(reached, undefined), Deferred.await(going))));
    const content = Stream.concat(Stream.take(streamOf(known), 1), Stream.concat(waiting, Stream.drop(streamOf(known), 1)));
    const posting = yield* apart(engine.post({ ...written(asked), content: { text: besideAFile(asked, text), files: [outgoing(content)] } }));
    if (Option.isNone(yield* withinTurns(Deferred.await(reached), longest))) return judged([`${when}: the bridge did not ask for the second chunk within ${Duration.toSeconds(longest)} s`]);
    const late = yield* endsQuietly(asked, when, Deferred.succeed(going, undefined));
    const answer = yield* answerOf(asked, posting);
    return judged([...wrongOutcome(answer, when, "Rejected"), ...wrongReason(answer, when), ...late, ...wrongCount(asked, 0, when)]);
  }).pipe(Effect.scoped);

const endsAMessage = (asked: Asked) =>
  Effect.gen(function* () {
    const { engine, stage, longest } = asked;
    const when = "an end while a message waits for its answer";
    yield* stage.play({ _tag: "NextWrite", ends: "held", ...asked.sample.later });
    const posting = yield* apart(engine.post({ ...written(asked), content: { text } }));
    if (!(yield* isSoon(() => stage.count("writes") > 0, longest))) return judged([`${when}: no message reached the service within ${Duration.toSeconds(longest)} s`]);
    if (Option.isSome(yield* withinTurns(Fiber.join(posting), early))) return judged([], ["the write ended before the connection, although the service holds its answer after NextWrite with held"]);
    const late = yield* endsQuietly(asked, when);
    const answer = yield* answerOf(asked, posting);
    return judged([...wrongOutcome(answer, when, "Unknown"), ...late, ...wrongCount(asked, 1, when)]);
  }).pipe(Effect.scoped);

const failures = new Set([...ChatError.ChatErrorReason.members, WriterRetired, KeyUnread].map(({ identifier }) => identifier.slice(identifier.lastIndexOf("/") + 1)));

const endingOf = (seen: Answered | Downloaded) => {
  if ("arrival" in seen) return seen.arrival.stopped ?? { refused: `${seen.arrival.file.byteLength} bytes and no failure` };
  return "json" in seen ? { refused: `${JSON.stringify(seen.json)} and no failure` } : seen;
};

const wrongEnding = (seen: Answered | Downloaded, when: string) => {
  const ending = endingOf(seen);
  return "refused" in ending && failures.has(ending.refused) ? [] : [`${when}: it ended with ${said(ending)}, and only a BridgeFailure is right`];
};

const isUnsupported = (answer: Answered) => "json" in answer && isObject(answer.json) && answer.json["_tag"] === "Rejected" && isObject(answer.json["reason"]) && answer.json["reason"]["_tag"] === "Unsupported";

const wrongRefusal = (answer: Answered, when: string) => (isUnsupported(answer) || wrongOutcome(answer, when, "Rejected").length + wrongReason(answer, when).length === 0 ? [] : [`${when}: it answered ${JSON.stringify("json" in answer ? answer.json : answer)}, and only Rejected with Transport is right`]);

const endsADownload = (asked: Asked) =>
  Effect.gen(function* () {
    const { stage } = asked;
    const when = "an end in the middle of a download";
    yield* held(asked, known, { stalls: true });
    const problems = yield* shared(asked);
    if (problems.length > 0) return judged(problems);
    const before = stage.count("open downloads");
    const reading = yield* apart(fetched(asked));
    if (!(yield* isDownloading(asked, before))) return uncounted(asked, "open downloads", stalled);
    const late = yield* endsQuietly(asked, when);
    const open = stage.open();
    const isOver = reading.pollUnsafe() !== undefined;
    return judged([...late, ...(isOver ? wrongEnding(yield* Fiber.join(reading), when) : [`${when}: the download goes on`]), ...(open === 0 ? [] : [`${when}: ${open} requests are open after the end, and only 0 is right`])]);
  }).pipe(Effect.scoped);

const refusesLateCalls = (asked: Asked) =>
  Effect.gen(function* () {
    const { engine, offers } = asked;
    const lacking = engine.lacking();
    const late = yield* stopped(asked, "an end before a call");
    const before = engine.traffic.asked();
    const wrong = yield* Effect.forEach(
      calls.filter((call) => offers(call) && !lacking.includes(call.needs)),
      ({ name, needs, ask }) =>
        Effect.map(withPatience(asked, ask(asked, `write-of-${name}`)), (answer) => {
          const when = `${name} after the end`;
          return ["post", "edit", "delete"].includes(needs) && !("arrival" in answer) ? wrongRefusal(answer, when) : wrongEnding(answer, when);
        }),
      { concurrency: "unbounded" },
    );
    const requests = engine.traffic.asked() - before;
    return judged([...late, ...wrong.flat(), ...(requests === 0 ? [] : [`calls after the end: the bridge called the service ${requests} times, and only 0 is right`])]);
  });

export const endProbes: ReadonlyArray<NamedProbe> = [
  { name: "end-during-an-upload", needs: "post", files: 1, probe: endsAnUpload },
  { name: "end-during-a-message", needs: "post", probe: endsAMessage },
  { name: "end-during-a-download", needs: "download", probe: endsADownload },
  { name: "calls-after-the-end", probe: refusesLateCalls },
];
