import { isDeepStrictEqual } from "node:util";
import { Duration, Effect, Option, Queue, type Schema } from "effect";
import type { Answered, Observed } from "../apps/engine/test/bridge/harness.ts";
import { withWantedAuthor } from "../apps/engine/test/bridge/own-writes.ts";
import { WriteRequestId } from "../packages/bridge-sdk/post.ts";
import { type Asked, isObject, judged, lateAfter, type NamedProbe } from "./bridge-conformance-files.ts";
import { withinTurns } from "../fixtures/chat/time.ts";

const text = "An invented text to look up";

const shown = (answer: Answered) => JSON.stringify("json" in answer ? answer.json : answer);

const withPatience = ({ longest }: Asked, asking: Effect.Effect<Answered>): Effect.Effect<Answered> => Effect.map(withinTurns(asking, longest), Option.getOrElse((): Answered => ({ refused: lateAfter(longest) })));

const post = (asked: Asked, id: string) => withPatience(asked, asked.engine.post({ id: WriteRequestId.make(id), thread: asked.engine.address(asked.sample.chat), content: { text } }));

const outcomeOf = (answer: Answered) => ("json" in answer && isObject(answer.json) ? answer.json["_tag"] : undefined);

const posted = (asked: Asked, id: string, ends: "accepted" | "lost", place: { readonly id: string; readonly at?: string }) =>
  Effect.gen(function* () {
    yield* asked.stage.play({ _tag: "NextWrite", ends, ...place });
    const answer = yield* post(asked, id);
    const wanted = ends === "accepted" ? "Submitted" : "Unknown";
    return outcomeOf(answer) === wanted ? [] : [`the post ${id} answered ${shown(answer)}, and only ${wanted} is right`];
  });

const addressOf = ({ engine, sample }: Asked, { id, at }: { readonly id: string; readonly at: string }): Schema.JsonObject => ({ id, thread: { ...engine.address(sample.chat) }, timestamp: at, authorId: sample.self, contentState: "normal" });

const isThePost = ({ engine }: Asked, answer: Answered, wanted: Schema.Json) => "json" in answer && isDeepStrictEqual(withWantedAuthor(engine, wanted, answer.json), wanted);

const lookedUp = (asked: Asked, id: string, when: string, isRight: (answer: Answered) => boolean, right: string) =>
  Effect.gen(function* () {
    const before = asked.stage.count("writes");
    const answer = yield* withPatience(asked, asked.engine.findPost(WriteRequestId.make(id)));
    const writes = asked.stage.count("writes") - before;
    return [...(isRight(answer) ? [] : [`${when}: findPost answered ${shown(answer)}, and only ${right} is right`]), ...(writes === 0 ? [] : [`${when}: findPost sent ${writes} writes, and it only reads`])];
  });

const finds = (asked: Asked, id: string, when: string, place: { readonly id: string; readonly at: string }) => {
  const wanted = addressOf(asked, place);
  return lookedUp(asked, id, when, (answer) => isThePost(asked, answer, wanted), JSON.stringify(wanted));
};

const findsExpiring = (asked: Asked) =>
  Effect.gen(function* () {
    if (asked.isWithout("expiring posts")) return judged([], ["the candidate is without expiring posts"]);
    const { mine, later } = asked.sample;
    yield* asked.stage.play({ _tag: "NextWrite", ends: "lost", ...mine, hides: "timer", until: later.at });
    yield* post(asked, "write-1");
    const wanted = { ...addressOf(asked, mine), contentState: "expiring", expiresAt: later.at };
    return judged(yield* lookedUp(asked, "write-1", "a post that expires", (answer) => isThePost(asked, answer, wanted), JSON.stringify(wanted)));
  });

const messages = ({ stage }: Asked, wanted: number, when: string) => (stage.count("writes") === wanted ? [] : [`${when}: the service has ${stage.count("writes")} messages, and only ${wanted} is right`]);

const findsOne = (ends: "accepted" | "lost", when: string) => (asked: Asked) =>
  Effect.gen(function* () {
    const { later } = asked.sample;
    const sent = yield* posted(asked, "write-1", ends, later);
    if (sent.length > 0) return judged(sent);
    return judged([...(yield* finds(asked, "write-1", when, later)), ...messages(asked, 1, when)]);
  });

const isReady = (event: Observed) => "json" in event && isObject(event.json) && event.json["_tag"] === "Health" && event.json["state"] === "ready";

const untilReady = ({ engine, longest }: Asked) => Queue.take(engine.events).pipe(Effect.repeat({ until: isReady }), withinTurns(longest), Effect.map(Option.isSome));

const findsLater = (asked: Asked) =>
  Effect.gen(function* () {
    const { later } = asked.sample;
    const sent = yield* posted(asked, "write-1", "lost", later);
    if (sent.length > 0) return judged(sent);
    const { disconnect, events, connect } = asked.engine;
    const connected = yield* withinTurns(Effect.andThen(Effect.andThen(disconnect, Queue.clear(events)), connect), asked.longest);
    if (Option.isNone(connected)) return judged([`the next connection: ${lateAfter(asked.longest)}`]);
    if (connected.value !== undefined) return judged([`the next connection ended with ${shown(connected.value)}`]);
    const wanted = addressOf(asked, later);
    const early = yield* lookedUp(asked, "write-1", "a post whose answer was lost, right after the next connect", (answer) => "refused" in answer || isThePost(asked, answer, wanted), `a failure or ${JSON.stringify(wanted)}`);
    if (!(yield* untilReady(asked))) return judged([...early, `the next connection reported no ready within ${Duration.toSeconds(asked.longest)} s`]);
    const when = "a post whose answer was lost, in the next connection";
    return judged([...early, ...(yield* finds(asked, "write-1", when, later)), ...messages(asked, 1, when)]);
  });

const tellsApart = (asked: Asked) =>
  Effect.gen(function* () {
    const { mine, later } = asked.sample;
    const sent = [...(yield* posted(asked, "write-1", "lost", mine)), ...(yield* posted(asked, "write-2", "accepted", later))];
    if (sent.length > 0) return judged(sent);
    return judged([...(yield* finds(asked, "write-1", "the first of two posts with one text", mine)), ...(yield* finds(asked, "write-2", "the second of two posts with one text", later))]);
  });

const findsNone = (asked: Asked) =>
  Effect.gen(function* () {
    const sent = yield* posted(asked, "write-1", "accepted", asked.sample.later);
    if (sent.length > 0) return judged(sent);
    return judged(yield* lookedUp(asked, "write-2", "an id that was never sent", (answer) => "json" in answer && answer.json === null, "null"));
  });

const failures = [
  { ends: "unavailable", when: "the status 502" },
  { ends: "cut", when: "a cut connection" },
  { ends: "lost", when: "an answer that nobody can read" },
] as const;

const failsAloud = (asked: Asked) =>
  Effect.gen(function* () {
    const { later } = asked.sample;
    const sent = yield* posted(asked, "write-1", "lost", later);
    if (sent.length > 0) return judged(sent);
    const wanted = addressOf(asked, later);
    const wrong = yield* Effect.forEach(failures, ({ ends, when }) =>
      Effect.andThen(asked.stage.play({ _tag: "NextLookup", ends }), lookedUp(asked, "write-1", when, (answer) => "refused" in answer || isThePost(asked, answer, wanted), "a failure")),
    );
    return judged(wrong.flat());
  });

const failsWithoutATime = (asked: Asked) =>
  Effect.gen(function* () {
    if (asked.isWithout("posts without a time")) return judged([], ["the candidate is without posts without a time"]);
    const sent = yield* posted(asked, "write-1", "lost", { id: asked.sample.later.id });
    if (sent.length > 0) return judged(sent);
    return judged(yield* lookedUp(asked, "write-1", "a post without a time", (answer) => "refused" in answer, "a failure"));
  });

export const lookupProbes: ReadonlyArray<NamedProbe> = [
  { name: "lookup-of-an-accepted-post", needs: "findPost", probe: findsOne("accepted", "an accepted post") },
  { name: "lookup-after-a-lost-answer", needs: "findPost", probe: findsOne("lost", "a post whose answer was lost") },
  { name: "lookup-in-the-next-connection", needs: "findPost", probe: findsLater },
  { name: "lookup-of-equal-texts", needs: "findPost", probe: tellsApart },
  { name: "lookup-of-an-unknown-id", needs: "findPost", probe: findsNone },
  { name: "lookup-that-fails", needs: "findPost", probe: failsAloud },
  { name: "lookup-of-an-expiring-post", needs: "findPost", probe: findsExpiring },
  { name: "lookup-without-a-time", needs: "findPost", probe: failsWithoutATime },
];
