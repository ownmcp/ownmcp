import { describe, expect, test } from "bun:test";
import { type Context, Effect, Fiber, Layer, Logger, Schedule } from "effect";
import { FixtureSite, layerWith } from "../../../../fixtures/site/site.ts";
import { AccountTurns } from "../../src/account-turns.ts";
import { deleteCaptures } from "../../src/capture-actions.ts";
import { DeviceStores } from "../../src/platform.ts";
import { productToolbox } from "../../src/product.ts";
import { owner, Principal } from "../../src/profiles.ts";
import { offeredIn } from "../authoring-engine.ts";
import { scratch } from "../harness.ts";
import { platformAt, runDaemon, testEndpoint } from "../platform-engine.ts";
import { signedInAs } from "./recording.ts";
import { type Answer, connectedAccount, engineAt, inWindow, living, lowered, onOwnWebsite, ownWebsites, reads, recordedIn, secondOrigin, type Services, websiteOrigin } from "./websites.ts";

const held = () => {
  const reached = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  let isHeld = false;
  const answer: Answer = async (forward) => {
    if (isHeld) return forward();
    isHeld = true;
    reached.resolve();
    setTimeout(released.resolve, 15_000);
    await released.promise;
    return forward();
  };
  return { answer, reached: Effect.promise(() => reached.promise), release: Effect.sync(() => released.resolve()) };
};

const timed = <A, E, R>(work: Effect.Effect<A, E, R>) =>
  Effect.suspend(() => {
    const begun = Date.now();
    return Effect.map(work, (value) => ({ value, isPrompt: Date.now() - begun < 10_000 }));
  });

type Ending = (account: string, end: Effect.Effect<unknown, unknown>) => Effect.Effect<unknown, unknown, Services>;

const endings: Readonly<Record<string, Ending>> = {
  "the assistant ends the recording": (_, end) => end,
  "the person pauses the account": (account) => Effect.flatMap(AccountTurns, ({ pause }) => pause(account)),
  "the access goes down to reading": (account) => lowered(account),
  "the person deletes the recordings": (account) => Effect.provideService(deleteCaptures({ account }), Principal, owner),
};

describe("a recording whose website never answers who is signed in", () => {
  for (const origins of [[websiteOrigin], [websiteOrigin, secondOrigin]])
    for (const [what, ends] of Object.entries(endings))
      test(`ends at once when ${what}, in an account with a known person at ${origins.length} of 2 origins`, async () => {
        const isKept = origins.length === 2 && what !== "the person pauses the account";
        const seen = await onOwnWebsite(({ website, started }) =>
          Effect.gen(function* () {
            const { account } = yield* connectedAccount(origins);
            const recording = yield* recordedIn(account);
            const question = held();
            website.answers(question.answer, websiteOrigin);
            const opening = yield* Effect.forkChild(recording.opens);
            yield* question.reached;
            const ended = yield* timed(ends(account, recording.end));
            const step = yield* timed(Fiber.join(opening));
            const left = yield* Effect.repeat(Effect.sync(() => living(started)), { until: (count) => count === (isKept ? 1 : 0), schedule: Schedule.max([Schedule.spaced("250 millis"), Schedule.recurs(40)]) });
            return { ended: ended.isPrompt, step: step.value.said, answered: step.isPrompt, left, website: website.seen() };
          }),
        );
        expect(seen).toEqual({ ended: true, step: "RecordingOver", answered: true, left: isKept ? 1 : 0, website: [] });
      }, 120_000);

  for (const origins of [[websiteOrigin], [websiteOrigin, secondOrigin]])
    test(`holds no stop of the engine, in an account with a known person at ${origins.length} of 2 origins`, async () => {
      const seen = await Effect.runPromise(
        Effect.gen(function* () {
          const website = yield* ownWebsites(yield* FixtureSite);
          return yield* Effect.promise(async () => {
            const { root, started, enrolment } = engineAt();
            const caught = Promise.withResolvers<Context.Context<Services>>();
            const toolbox = Effect.flatMap(Effect.context<never>(), (context) => Effect.andThen(Effect.sync(() => caught.resolve(context as Context.Context<Services>)), productToolbox));
            const daemon = runDaemon(platformAt(root).place, testEndpoint(scratch("unanswered-endpoint")), undefined, enrolment, undefined, undefined, undefined, undefined, toolbox, offeredIn([websiteOrigin, secondOrigin]));
            await daemon.announced;
            const context = await caught.promise;
            const recording = await Effect.runPromise(Effect.provideContext(Effect.andThen(Effect.flatMap(DeviceStores, ({ ensure }) => ensure), Effect.flatMap(connectedAccount(origins), ({ account }) => recordedIn(account))), context));
            const question = held();
            website.answers(question.answer, websiteOrigin);
            const opening = Effect.runPromise(recording.opens);
            await Effect.runPromise(question.reached);
            const { isPrompt } = await Effect.runPromise(timed(Effect.promise(daemon.stop)));
            const left = living(started);
            await Effect.runPromise(question.release);
            const { said } = await opening;
            return { isPrompt, left, isOpened: said === "navigated" };
          });
        }).pipe(Effect.scoped, Effect.provide(Layer.merge(layerWith({}), Logger.layer([])))),
      );
      expect(seen).toEqual({ isPrompt: true, left: 0, isOpened: false });
    }, 120_000);

  test("leaves no Chrome when it ends while the page for the question still loads", async () => {
    const seen = await onOwnWebsite(({ website, started }) =>
      Effect.gen(function* () {
        const { account } = yield* connectedAccount([websiteOrigin]);
        const recording = yield* recordedIn(account);
        const page = held();
        website.answersStart(page.answer);
        const opening = yield* Effect.forkChild(recording.opens);
        yield* page.reached;
        yield* recording.end;
        const { said } = yield* Fiber.join(opening);
        yield* page.release;
        yield* Effect.sleep("2 seconds");
        return { said, left: living(started) };
      }),
    );
    expect(seen).toEqual({ said: "RecordingOver", left: 0 });
  }, 120_000);

  for (const isToolFirst of [true, false])
    test(`ends after the tool of its account that ${isToolFirst ? "already waits for the website" : "waits behind the question"}, and the tool gets its answer`, async () => {
      const seen = await onOwnWebsite(({ website, started }) =>
        Effect.gen(function* () {
          const { account } = yield* connectedAccount([websiteOrigin]);
          const recording = yield* recordedIn(account);
          yield* recording.show;
          yield* inWindow(started, signedInAs("a"));
          yield* Effect.repeat(reads(account), { until: (status) => status === 200, schedule: Schedule.max([Schedule.spaced("500 millis"), Schedule.recurs(20)]) });
          const [question, tool] = [held(), held()];
          website.answersTools(tool.answer);
          const reading = Effect.forkChild(reads(account));
          const asking = Effect.andThen(Effect.sync(() => website.answers(question.answer, websiteOrigin)), Effect.forkChild(recording.opens));
          const early = isToolFirst ? yield* Effect.tap(reading, tool.reached) : undefined;
          const opening = yield* isToolFirst ? asking : Effect.tap(asking, question.reached);
          const late = early ?? (yield* reading);
          yield* Effect.sleep("1 second");
          const ending = yield* Effect.forkChild(timed(recording.end));
          yield* Effect.sleep("1 second");
          const during = living(started);
          yield* tool.release;
          const answer = yield* Fiber.join(late);
          const { isPrompt } = yield* Fiber.join(ending);
          const step = yield* Fiber.join(opening);
          return { step, isPrompt, during, answer, left: living(started) };
        }),
      );
      expect(seen).toEqual({ step: { said: "RecordingOver" }, isPrompt: true, during: 1, answer: 200, left: 0 });
    }, 120_000);
});
