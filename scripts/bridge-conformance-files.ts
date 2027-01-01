import { isDeepStrictEqual } from "node:util";
import { Deferred, Duration, Effect, Fiber, Option, Queue, Schedule, Schema, Stream } from "effect";
import { type Answered, digestOf, type Downloaded, type Engine, type HeldPart, isOffered, type Refused } from "../apps/engine/test/bridge/harness.ts";
import type { Feature, Sample, SentFile, Stage, Write } from "../fixtures/chat/case.ts";
import { isTaking } from "../fixtures/chat/happening.ts";
import type { Capabilities, ChangeKind, ChatOperation } from "../packages/bridge-sdk/capabilities.ts";
import { MessageId } from "../packages/bridge-sdk/identity.ts";
import { BridgeAttachment, FileStopped, type OutgoingFile } from "../packages/bridge-sdk/media.ts";
import { WriteRequestId } from "../packages/bridge-sdk/post.ts";
import { turnsOf, withinTurns } from "../fixtures/chat/time.ts";
import type { WatchedStage } from "./bridge-conformance-writes.ts";

export interface Judged {
  readonly problems: ReadonlyArray<string>;
  readonly left: ReadonlyArray<string>;
}

export interface Asked {
  readonly engine: Engine;
  readonly stage: WatchedStage;
  readonly sample: Sample;
  readonly longest: Duration.Duration;
  readonly resendWatch: Duration.Duration;
  readonly takesTextWithFile: boolean;
  readonly isWithout: (feature: Feature) => boolean;
  readonly offers: (held: Pick<NamedProbe, "needs" | "files">) => boolean;
}

export interface NamedProbe {
  readonly name: string;
  readonly needs?: ChatOperation;
  readonly files?: number;
  readonly brings?: ChangeKind;
  readonly applies?: (capabilities: Capabilities) => boolean;
  readonly probe: (asked: Asked) => Effect.Effect<Judged>;
}

const encoder = new TextEncoder();

const partBytes = 100;

const partsOf = (letters: string) => [...letters].map((letter) => encoder.encode(letter.repeat(partBytes)));

const contentOf = (letters: string) => Buffer.concat(partsOf(letters)).toString("utf8");

export const known = "abc";

const changed = "defg";

const altered = "xbc";

const wholeBytes = partBytes * known.length;

const file = { id: "file-1", name: "invented.txt", contentType: "text/plain" };

export const judged = (problems: ReadonlyArray<string>, left: ReadonlyArray<string> = []): Judged => ({ problems, left });

export const uncounted = ({ isWithout }: Asked, counter: "confirmations" | "open downloads", what: string) =>
  isWithout(counter) ? judged([], [`the candidate is without ${counter}`]) : judged([`the stage counts no ${what}, so this probe sees nothing: count it, or name "${counter}" in without if the platform has none`]);

const withoutVersion = "the bridge gives no version of a file, and OwnMCP then never asks it to go on";

const withoutFileType = "the candidate is without file types, so the check compares the name, the size and the SHA-256 of a sent file and leaves out its type";

export const lateAfter = (longest: Duration.Duration) => `no answer came within ${Duration.toSeconds(longest)} s`;

export const held = ({ stage }: Asked, letters: string, more: { readonly version?: string; readonly sends?: number; readonly unstated?: true; readonly stalls?: true } = {}) => stage.play({ _tag: "FileHeld", id: file.id, host: "media-invented-1", content: contentOf(letters), version: "version-1", ...more });

type Given = Pick<BridgeAttachment, "id" | "locator">;

const given = new WeakMap<Engine, Given>();

const readGiven = Schema.decodeUnknownOption(BridgeAttachment);

const givenIn = (value: Schema.Json): ReadonlyArray<Given> => {
  if (Array.isArray(value)) return value.flatMap(givenIn);
  if (typeof value !== "object" || value === null) return [];
  return Object.entries(value).flatMap(([key, held]) => (key === "attachments" && Array.isArray(held) ? held.flatMap((one) => Option.toArray(readGiven(one))) : givenIn(held)));
};

export const shared = ({ engine, stage, sample, longest }: Asked) =>
  Effect.gen(function* () {
    const { chat, person, one } = sample;
    yield* stage.play({ _tag: "MessageSent", message: { chat, id: one.id, at: one.at, from: person, mine: false, text: "The invented file", files: [{ ...file }] } });
    const arrived = yield* Queue.take(engine.events).pipe(
      Effect.map((seen) => ("json" in seen ? givenIn(seen.json)[0] : undefined)),
      Effect.repeat({ until: (found) => found !== undefined }),
      withinTurns(longest),
    );
    const found = Option.getOrUndefined(arrived);
    if (found === undefined) return [`the message with the file: ${lateAfter(longest)}`];
    given.set(engine, { id: found.id, ...(found.locator === undefined ? {} : { locator: found.locator }) });
    return [];
  });

export const fetched = ({ engine, sample, longest }: Asked, part?: HeldPart, { size, maxBytes = partBytes * changed.length }: { readonly size?: number; readonly maxBytes?: number } = {}): Effect.Effect<Downloaded> => {
  const source = { thread: engine.address(sample.chat), messageId: MessageId.make(sample.one.id) };
  return engine.fetchFile({ source, attachment: { ...file, ...given.get(engine), ...(size === undefined ? {} : { size }) }, maxBytes }, part).pipe(withinTurns(longest), Effect.map(Option.getOrElse((): Downloaded => ({ refused: lateAfter(longest) }))));
};

export const said = (seen: Exclude<Downloaded, { readonly arrival: unknown }>) => ("malformed" in seen ? seen.malformed : [seen.refused, seen.detail].filter((part) => part !== undefined).join(" "));

const wrongIn = (seen: Downloaded, letters: string, when: string): ReadonlyArray<string> => {
  if (!("arrival" in seen)) return [`${when}: ${said(seen)}`];
  const { file: bytes, stopped } = seen.arrival;
  if (stopped !== undefined) return [`${when}: the download ended with ${said(stopped)} after ${bytes.byteLength} bytes`];
  const wanted = encoder.encode(contentOf(letters));
  return digestOf(bytes) === digestOf(wanted) ? [] : [`${when}: OwnMCP holds ${bytes.byteLength} bytes, and they are not the ${wanted.byteLength} bytes of the file`];
};

const versionIn = (seen: Downloaded) => ("arrival" in seen ? seen.arrival.version : undefined);

const sizeIn = (seen: Downloaded) => ("arrival" in seen ? seen.arrival.size : undefined);

const startIn = (seen: Downloaded) => ("arrival" in seen ? seen.arrival.from : undefined);

const firstPart = (version: string): HeldPart => ({ bytes: encoder.encode(contentOf(known.slice(0, 1))), version });

const begun = (asked: Asked) =>
  Effect.gen(function* () {
    yield* held(asked, known);
    const late = yield* shared(asked);
    if (late.length > 0) return { problems: late };
    const first = yield* fetched(asked);
    return { problems: wrongIn(first, known, "the whole file"), version: versionIn(first), size: sizeIn(first) };
  });

const goesOn = (asked: Asked) =>
  Effect.gen(function* () {
    const { problems, version } = yield* begun(asked);
    if (problems.length > 0) return judged(problems);
    if (version === undefined) return judged([], [withoutVersion]);
    const before = asked.stage.count("requests for a range");
    const next = yield* fetched(asked, firstPart(version));
    const ranges = asked.stage.count("requests for a range") - before;
    const when = `an unchanged file from byte ${partBytes} on`;
    const wrong = [...wrongIn(next, known, when), ...("arrival" in next && versionIn(next) !== version ? [`${when}: version is ${String(versionIn(next))}, and it was ${version}`] : [])];
    if (startIn(next) === 0) return judged(wrong, ["the bridge starts at 0 again, although the version is the same"]);
    return judged([...wrong, ...(ranges === 1 ? [] : [`${when}: the service saw ${ranges} requests for a range, and only 1 is right`])]);
  });

const changes = [
  { letters: changed, version: "version-2", name: "a changed file" },
  { letters: altered, version: "version-3", name: "a changed file of the same size" },
] as const;

const startsAgain = (asked: Asked) =>
  Effect.gen(function* () {
    const { problems, version } = yield* begun(asked);
    if (problems.length > 0) return judged(problems);
    if (version === undefined) return judged([], [withoutVersion]);
    const wrong = yield* Effect.forEach(changes, ({ letters, version: next, name }) =>
      Effect.gen(function* () {
        yield* held(asked, letters, { version: next });
        const seen = yield* fetched(asked, firstPart(version));
        const when = `${name} from byte ${partBytes} on`;
        const now = versionIn(seen);
        return [
          ...wrongIn(seen, letters, when),
          ...("arrival" in seen && startIn(seen) !== 0 ? [`${when}: from is ${startIn(seen)}, and only 0 is right`] : []),
          ...("arrival" in seen && (now === undefined || now === version) ? [`${when}: version is ${String(now)}, and the bytes have changed since ${version}`] : []),
        ];
      }),
    );
    return judged(wrong.flat());
  });

const claimsNothing = (asked: Asked) =>
  Effect.gen(function* () {
    const { problems, version } = yield* begun(asked);
    if (problems.length > 0) return judged(problems);
    const next = yield* fetched(asked, firstPart("a version that nobody gave"));
    const when = `a file from byte ${partBytes} on, with a version that the bridge never gave`;
    return judged([
      ...wrongIn(next, known, when),
      ...("arrival" in next && startIn(next) !== 0 ? [`${when}: from is ${startIn(next)}, and only 0 is right`] : []),
      ...("arrival" in next && versionIn(next) !== version ? [`${when}: version is ${String(versionIn(next))}, and it was ${String(version)}`] : []),
    ]);
  });

const endOf = (seen: Downloaded): Refused | undefined => {
  if ("arrival" in seen) return seen.arrival.stopped;
  return "refused" in seen ? seen : undefined;
};

const isStopped = (seen: Downloaded, ...reasons: ReadonlyArray<string>) => {
  const end = endOf(seen);
  return end?.refused === "DownloadStopped" && reasons.some((reason) => reason === end.detail);
};

const lostConnections: ReadonlyArray<string | undefined> = ["PlatformUnavailable", "Transport"];

interface RightEnd {
  readonly right: string;
  readonly isRight: (seen: Downloaded) => boolean;
}

const sizes: ReadonlyArray<RightEnd & { readonly sends: number; readonly name: string }> = [
  { sends: wholeBytes - partBytes / 2, name: "fewer", right: "DownloadStopped interrupted or a lost connection", isRight: (seen) => isStopped(seen, "interrupted") || lostConnections.includes(endOf(seen)?.refused) },
  { sends: wholeBytes + partBytes, name: "more", right: `DownloadStopped interrupted or limit or the ${wholeBytes} bytes of the size`, isRight: (seen) => isStopped(seen, "interrupted", "limit") || wrongIn(seen, known, "").length === 0 },
];

const atTheLimit: RightEnd = { right: "DownloadStopped interrupted or limit", isRight: (seen) => isStopped(seen, "interrupted", "limit") };

const wrongEnd = (seen: Downloaded, when: string, { right, isRight }: RightEnd) => {
  if (isRight(seen)) return [];
  const stopped = endOf(seen);
  const read = "arrival" in seen ? ` after ${seen.arrival.file.byteLength} bytes` : "";
  const ended = "malformed" in seen ? seen.malformed : stopped === undefined ? "success" : said(stopped);
  return [`${when}: the download ended with ${ended}${read}, and only ${right} is right`];
};

const withoutSize = "the bridge gives no size with the bytes, and the check then sends a wrong one only with a size in the message";

const fromTheMiddle = (version: string | undefined) => (version === undefined ? [`from the middle, ${withoutVersion}`] : []);

const stopsAtItsSize = (asked: Asked) =>
  Effect.gen(function* () {
    const { problems, version, size: given } = yield* begun(asked);
    if (problems.length > 0) return judged(problems);
    const starts = [undefined, ...(version === undefined ? [] : [firstPart(version)])];
    const stated = [{ more: { size: wholeBytes }, of: "the size" }, ...(given === undefined ? [] : [{ more: {}, of: "the size that only the provider states" }])];
    const wrong = yield* Effect.forEach(starts.flatMap((part) => stated.flatMap((where) => sizes.map((size) => ({ part, ...where, size })))), ({ part, more, of, size }) =>
      Effect.andThen(held(asked, known, { sends: size.sends }), Effect.map(fetched(asked, part, more), (seen) => wrongEnd(seen, `${size.name} bytes than ${of}, from byte ${part?.bytes.byteLength ?? 0} on`, size))),
    );
    return judged(wrong.flat(), [...fromTheMiddle(version), ...(given === undefined ? [withoutSize] : [])]);
  });

const stopsAtTheLimit = (asked: Asked) =>
  Effect.gen(function* () {
    const { problems, version } = yield* begun(asked);
    if (problems.length > 0) return judged(problems);
    const maxBytes = wholeBytes - partBytes;
    const cut = (where: string, part?: HeldPart) => Effect.map(fetched(asked, part, { maxBytes }), (seen) => wrongEnd(seen, `a file of ${wholeBytes} bytes${where} with maxBytes ${maxBytes}`, atTheLimit));
    const stated = [...(yield* cut("")), ...(version === undefined ? [] : yield* cut(` from byte ${partBytes} on`, firstPart(version)))];
    yield* held(asked, known, { unstated: true });
    const open = yield* fetched(asked);
    const wrong = wrongIn(open, known, "a file without a stated size");
    const isStated = sizeIn(open) !== undefined;
    const unstated = wrong.length > 0 || isStated ? wrong : [...(yield* cut(" without a stated size")), ...(version === undefined ? [] : yield* cut(` without a stated size from byte ${partBytes} on`, firstPart(version)))];
    return judged([...stated, ...unstated], [...fromTheMiddle(version), ...(isStated ? ["the bridge gives a size after FileHeld with unstated"] : [])]);
  });

const poll = Duration.millis(10);

const steadyPolls = 50;

export const isSoon = (isSo: () => boolean, limit: Duration.Duration) => Effect.sync(isSo).pipe(Effect.repeat({ until: (is) => is, schedule: Schedule.spaced(poll) }), withinTurns(limit), Effect.map(Option.isSome));

export const stalled = "open download after FileHeld with stalls";

export const apart = <A>(running: Effect.Effect<A>) => Effect.acquireRelease(Effect.forkDetach(running, { startImmediately: true }), (fiber) => Effect.sync(() => fiber.interruptUnsafe()));

export const isDownloading = ({ stage, longest }: Asked, before: number) =>
  Effect.suspend(() => {
    let steady = 0;
    return isSoon(() => (steady = stage.count("open downloads") > before ? steady + 1 : 0) === steadyPolls, longest);
  });

const letsGo = (asked: Asked) =>
  Effect.gen(function* () {
    const { problems } = yield* begun(asked);
    if (problems.length > 0) return judged(problems);
    const { stage, resendWatch } = asked;
    yield* held(asked, known, { stalls: true });
    const open = () => stage.count("open downloads");
    const before = open();
    const reading = yield* Effect.forkDetach(fetched(asked));
    const isOpen = yield* isDownloading(asked, before);
    reading.interruptUnsafe();
    if (!isOpen) return uncounted(asked, "open downloads", stalled);
    const isClosed = yield* isSoon(() => open() <= before, resendWatch);
    return judged(isClosed ? [] : [`a download that ends in its middle: ${open() - before} requests are open ${Duration.toSeconds(resendWatch)} s after its end, and only 0 is right`]);
  });

const text = "An invented text with a file";

export const besideAFile = ({ takesTextWithFile }: Asked, said: string) => (takesTextWithFile ? said : "");

export const isTextRefusedWithFile = ({ descriptor: { limits } }: Capabilities) => limits?.fileWithoutText === true;

export const streamOf = (letters: string) => Stream.fromIterable(partsOf(letters), { chunkSize: 1 });

const stoppedAfter = (chunks: number) => Stream.concat(Stream.take(streamOf(known), chunks), Stream.fail(new FileStopped()));

export const outgoing = (content: OutgoingFile["content"] = streamOf(known), letters = known, name = file.name): OutgoingFile => ({ name, contentType: file.contentType, size: partBytes * letters.length, sha256: digestOf(encoder.encode(contentOf(letters))), content });

const asking = ({ engine, sample }: Asked, id: string, files: ReadonlyArray<OutgoingFile>, limit: Duration.Duration, own: string): Effect.Effect<Answered> =>
  engine.post({ id: WriteRequestId.make(id), thread: engine.address(sample.chat), content: { text: own, files } }).pipe(
    withinTurns(limit),
    Effect.map(Option.getOrElse((): Answered => ({ refused: lateAfter(limit) }))),
  );

const sending = (asked: Asked, id: string, files: ReadonlyArray<OutgoingFile>, limit: Duration.Duration, own = text) => asking(asked, id, files, limit, besideAFile(asked, own));

const posted = (asked: Asked, files: ReadonlyArray<OutgoingFile>) => Effect.tap(sending(asked, "write-1", files, asked.longest), turnsOf(asked.resendWatch));

export const isObject = (value: Schema.Json | undefined): value is Schema.JsonObject => typeof value === "object" && value !== null && !Array.isArray(value);

const outcomeIn = (answer: Answered) => ("json" in answer && isObject(answer.json) ? answer.json : undefined);

const isAnswered = (answer: Answered, outcome: string) => outcomeIn(answer)?.["_tag"] === outcome;

export const wrongOutcome = (answer: Answered, when: string, ...outcomes: ReadonlyArray<string>) => (outcomes.some((outcome) => isAnswered(answer, outcome)) ? [] : [`${when}: post answered ${JSON.stringify("json" in answer ? answer.json : answer)}, and only ${outcomes.join(" or ")} is right`]);

export const wrongCount = ({ stage }: Asked, wanted: number, when: string) => (stage.count("writes") === wanted ? [] : [`${when}: the service has ${stage.count("writes")} messages, and only ${wanted} is right`]);

const messageOf = (asked: Asked, files: ReadonlyArray<SentFile>, own = text): Write => ({ operation: "post", chat: asked.sample.chat, text: besideAFile(asked, own), files: files.map(({ name, contentType, size, sha256 }) => ({ name, contentType, size, sha256 })) });

const comparableWrite = ({ isWithout }: Asked, write: Write | undefined) => (!isWithout("file types") || write?.files === undefined ? write : { ...write, files: write.files.map(({ contentType: _, ...kept }) => kept) });

const wrongMessage = (asked: Asked, right: ReadonlyArray<Write>, when: string) => {
  const [seen, ...wanted] = [asked.stage.lastWrite(), ...right].map((write) => comparableWrite(asked, write));
  return wanted.some((message) => isDeepStrictEqual(seen, message)) ? [] : [`${when}: the service holds ${JSON.stringify(seen)}, and only ${wanted.map((message) => JSON.stringify(message)).join(" or ")} is right`];
};

export const wrongReason = (answer: Answered, when: string) => {
  const reason = outcomeIn(answer)?.["reason"];
  const isRepeatable = isObject(reason) && reason["_tag"] === "Transport" && reason["retry"] === "retry";
  return isAnswered(answer, "Rejected") && !isRepeatable ? [`${when}: the reason is ${JSON.stringify(reason)}, and only Transport with retry is right`] : [];
};

const arrivesWhole = (files: ReadonlyArray<OutgoingFile>, when: string) => (asked: Asked) =>
  Effect.gen(function* () {
    yield* asked.stage.play({ _tag: "NextWrite", ends: "accepted", ...asked.sample.later });
    const answer = yield* posted(asked, files);
    return judged([...wrongOutcome(answer, when, "Submitted"), ...wrongCount(asked, 1, when), ...wrongMessage(asked, [messageOf(asked, files)], when)], asked.isWithout("file types") ? [withoutFileType] : []);
  });

const staysWithoutATime = (asked: Asked) =>
  Effect.gen(function* () {
    if (asked.isWithout("posts without a time")) return judged([], ["the candidate is without posts without a time"]);
    yield* asked.stage.play({ _tag: "NextWrite", ends: "accepted", id: asked.sample.later.id });
    const when = "a file whose message comes without a time";
    return judged(wrongOutcome(yield* posted(asked, [outgoing()]), when, "Submitted"));
  });

const staysUnsent = (files: ReadonlyArray<OutgoingFile>, when: string) => (asked: Asked) => Effect.map(posted(asked, files), (answer) => judged([...wrongOutcome(answer, when, "Rejected"), ...wrongReason(answer, when), ...wrongCount(asked, 0, when)]));

const readsAgain = (asked: Asked) =>
  Effect.gen(function* () {
    let readings = 0;
    yield* asked.stage.play({ _tag: "NextWrite", ends: "accepted", ...asked.sample.later });
    const files = [outgoing(Stream.suspend(() => streamOf((readings += 1) === 1 ? known : altered)))];
    const answer = yield* posted(asked, files);
    const when = "a file whose second reading stops";
    const isUnsent = isAnswered(answer, "Rejected");
    return judged([...wrongOutcome(answer, when, "Submitted", "Rejected"), ...wrongReason(answer, when), ...wrongCount(asked, isUnsent ? 0 : 1, when), ...(isUnsent ? [] : wrongMessage(asked, [messageOf(asked, files)], when))]);
  });

const isSentOnce = (ends: "accepted" | "lost" | "unavailable" | "cut", outcome: "Submitted" | "Unknown", first: string) => (asked: Asked) =>
  Effect.gen(function* () {
    yield* asked.stage.play({ _tag: "NextWrite", ends, ...(isTaking(ends) ? asked.sample.later : {}) });
    const wrong = yield* Effect.forEach([first, `the same request after ${first}`], (when) => Effect.map(posted(asked, [outgoing()]), (answer) => [...wrongOutcome(answer, when, outcome), ...wrongCount(asked, 1, when)]));
    return judged(wrong.flat());
  });

const refusesATextBesideAFile = (asked: Asked) =>
  Effect.gen(function* () {
    const when = "a text beside a file";
    let readings = 0;
    const answer = yield* asking(asked, "write-1", [outgoing(Stream.suspend(() => ((readings += 1), streamOf(known))))], asked.longest, text);
    yield* turnsOf(asked.resendWatch);
    const reason = outcomeIn(answer)?.["reason"];
    const isInvalid = isObject(reason) && reason["_tag"] === "InvalidRequest";
    return judged([
      ...wrongOutcome(answer, when, "Rejected"),
      ...(isAnswered(answer, "Rejected") && !isInvalid ? [`${when}: the reason is ${JSON.stringify(reason)}, and only InvalidRequest is right`] : []),
      ...wrongCount(asked, 0, when),
      ...(readings === 0 ? [] : [`${when}: the bridge read the file ${readings} times, and only 0 is right`]),
    ]);
  });

const other = "other.txt";

interface OnePost {
  readonly id: string;
  readonly said: string;
  readonly file: OutgoingFile;
  readonly when: string;
}

const sentAs = (asked: Asked, one: OnePost, ...others: ReadonlyArray<OnePost>) =>
  Effect.map(sending(asked, one.id, [one.file], Duration.times(asked.longest, 2), one.said), (answer) => {
    const right = [one, ...others].map(({ file: sent, said: own }) => messageOf(asked, [sent], own));
    return [...wrongOutcome(answer, one.when, "Submitted"), ...wrongMessage(asked, right, one.when)];
  });

const sendsAnotherAfter = (asked: Asked) =>
  Effect.gen(function* () {
    const { stage, sample, resendWatch } = asked;
    yield* stage.play({ _tag: "NextWrite", ends: "accepted", ...sample.mine });
    const first = yield* sentAs(asked, { id: "write-1", said: text, file: outgoing(), when: "the first of two posts" });
    yield* stage.play({ _tag: "NextWrite", ends: "accepted", ...sample.later });
    const second = yield* sentAs(asked, { id: "write-2", said: text, file: outgoing(streamOf(changed), changed, other), when: "the second of two posts" });
    yield* turnsOf(resendWatch);
    return judged([...first, ...second, ...wrongCount(asked, 2, "two posts")]);
  });

const sendsAnotherDuring = (asked: Asked) =>
  Effect.gen(function* () {
    const { stage, sample, longest, resendWatch } = asked;
    const [reached, going] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()];
    const isMine = stage.play({ _tag: "NextWrite", ends: "accepted", ...sample.mine });
    const waiting = Stream.drain(
      Stream.fromEffect(
        Effect.gen(function* () {
          yield* Deferred.succeed(reached, undefined);
          if (Option.isNone(yield* withinTurns(Deferred.await(going), longest))) yield* isMine;
          yield* Deferred.succeed(going, undefined);
        }),
      ),
    );
    const content = Stream.concat(Stream.take(streamOf(known), 1), Stream.concat(waiting, Stream.drop(streamOf(known), 1)));
    const overtaken = { id: "write-1", said: text, file: outgoing(content), when: "a post that another one overtakes" };
    const overtaking = { id: "write-2", said: "Another invented text with a file", file: outgoing(streamOf(changed), changed), when: "a post during the upload of another one" };
    yield* isMine;
    const sent = yield* Effect.forkScoped(sentAs(asked, overtaken, overtaking));
    yield* Effect.raceFirst(Deferred.await(reached), Effect.asVoid(Fiber.await(sent)));
    yield* stage.play({ _tag: "NextWrite", ends: "accepted", ...sample.later });
    const second = yield* sentAs(asked, overtaking, overtaken);
    yield* isMine;
    yield* Deferred.succeed(going, undefined);
    const first = yield* Fiber.join(sent);
    yield* turnsOf(resendWatch);
    return judged([...first, ...second, ...wrongCount(asked, 2, "two posts at the same time")]);
  }).pipe(Effect.scoped);

export const fileProbes: ReadonlyArray<NamedProbe> = [
  { name: "download-from-the-middle", needs: "download", probe: goesOn },
  { name: "download-of-a-changed-file", needs: "download", probe: startsAgain },
  { name: "download-with-an-unknown-version", needs: "download", probe: claimsNothing },
  { name: "download-of-another-size", needs: "download", probe: stopsAtItsSize },
  { name: "download-above-the-limit", needs: "download", probe: stopsAtTheLimit },
  { name: "download-that-is-dropped", needs: "download", probe: letsGo },
  { name: "upload-in-three-chunks", needs: "post", files: 1, probe: arrivesWhole([outgoing()], `a file in ${known.length} chunks`) },
  { name: "upload-without-a-time", needs: "post", files: 1, probe: staysWithoutATime },
  { name: "upload-of-two-files", needs: "post", files: 2, probe: arrivesWhole([outgoing(), outgoing(streamOf(changed), changed, other)], "two files") },
  { name: "upload-that-stops", needs: "post", files: 1, probe: staysUnsent([outgoing(stoppedAfter(1))], "a file that stops in its second chunk") },
  { name: "upload-that-stops-at-its-end", needs: "post", files: 1, probe: staysUnsent([outgoing(stoppedAfter(known.length))], "a file that stops after its last chunk") },
  { name: "upload-whose-second-file-stops", needs: "post", files: 2, probe: staysUnsent([outgoing(streamOf(changed), changed, other), outgoing(stoppedAfter(1))], "two files, and the second one stops") },
  { name: "upload-whose-second-reading-stops", needs: "post", files: 1, probe: readsAgain },
  { name: "upload-again-after-its-answer", needs: "post", files: 1, probe: isSentOnce("accepted", "Submitted", "an accepted post") },
  { name: "upload-with-a-lost-answer", needs: "post", files: 1, probe: isSentOnce("lost", "Unknown", "a lost answer") },
  { name: "upload-with-the-status-502", needs: "post", files: 1, probe: isSentOnce("unavailable", "Unknown", "the status 502") },
  { name: "upload-with-a-cut-connection", needs: "post", files: 1, probe: isSentOnce("cut", "Unknown", "a cut connection") },
  { name: "upload-after-another-one", needs: "post", files: 1, probe: sendsAnotherAfter },
  { name: "upload-during-another-one", needs: "post", files: 1, probe: sendsAnotherDuring },
  { name: "text-beside-a-file", needs: "post", files: 1, applies: isTextRefusedWithFile, probe: refusesATextBesideAFile },
];

export const leftOut = (capabilities: Capabilities, route: string, { needs, files = 0, brings }: Pick<NamedProbe, "needs" | "files" | "brings">): string | undefined => {
  if (brings !== undefined && !capabilities.deliveries.some(({ changeKinds }) => changeKinds.includes(brings))) return `capabilities.json leaves out ${brings}`;
  if (needs === undefined) return undefined;
  const missing = [needs, ...(needs === "findPost" ? (["post"] as const) : [])].find((operation) => !isOffered(capabilities, route, operation));
  if (missing !== undefined) return `capabilities.json leaves out ${missing}`;
  const allowed = capabilities.descriptor.limits?.filesPerMessage ?? 0;
  if (allowed < files) return `capabilities.json allows ${allowed} ${allowed === 1 ? "file" : "files"} in a message`;
  return needs !== "download" || capabilities.deliveries.some(({ changeKinds }) => changeKinds.includes("MessageCreated")) ? undefined : "capabilities.json leaves out MessageCreated, which brings the file";
};
