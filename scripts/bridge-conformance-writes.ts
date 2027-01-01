import { type Duration, Effect, Fiber, Schema } from "effect";
import type { Answered, Engine } from "../apps/engine/test/bridge/harness.ts";
import { hiddenWrites, isOfAWrite, type Judging, type OwnWrite, type SentFile, toldIn, writeProblems } from "../apps/engine/test/bridge/own-writes.ts";
import type { Feature, Sample, Stage } from "../fixtures/chat/case.ts";
import { type Happening, isTaking } from "../fixtures/chat/happening.ts";
import { turnsOf } from "../fixtures/chat/time.ts";
import type { Change } from "../packages/bridge-sdk/connect.ts";
import type { Mention } from "../packages/bridge-sdk/message.ts";
import { isSoon } from "./bridge-conformance-files.ts";
import { causedBy, type Played, sharedOccurrences, shownLocators, uncaused } from "./bridge-conformance-told.ts";

export interface WatchedStage extends Stage {
  readonly playUnnamed: Stage["play"];
  readonly nameWrite: (request: string, message: { readonly id: string; readonly at: string }) => void;
}

export interface Watched {
  readonly engine: Engine;
  readonly stage: WatchedStage;
  readonly rested: Effect.Effect<void>;
  readonly problems: (limit: Duration.Duration) => Effect.Effect<ReadonlyArray<string>>;
  readonly extras: () => ReadonlyArray<string>;
}

interface Asking {
  readonly id: string;
  readonly thread: { readonly id: string };
  readonly messageId?: string;
  readonly authorId?: string | null;
  readonly content?: { readonly text: string; readonly mentions?: ReadonlyArray<Mention>; readonly files?: ReadonlyArray<SentFile> };
}

type NextWrite = Extract<Happening, { readonly _tag: "NextWrite" }>;

const Outcome = Schema.Struct({ json: Schema.Struct({ _tag: Schema.Literals(["Submitted", "Rejected", "Unknown"]), request: Schema.String }) });

const hasOutcome = Schema.is(Outcome);

const outcomeOf = (answer: Answered): OwnWrite["outcome"] => (hasOutcome(answer) ? answer.json._tag : "Unknown");

const saidOf = ({ id, at, hides, until }: NextWrite) => ({ message: id, ...(at === undefined ? {} : { at }), ...(hides === undefined ? {} : { expires: until === undefined ? {} : { until } }) });

const contentOf = ({ content }: Asking) => (content === undefined ? {} : { text: content.text, mentions: content.mentions ?? [], files: (content.files ?? []).map(({ name, size, contentType }) => ({ name, size, ...(contentType === undefined ? {} : { contentType }) })) });

const refusesAll: ReadonlyArray<string> = ["kept", "lost", "held"];

export const watchedWrites = (engine: Engine, stage: Stage, self: string, watch: Duration.Duration, problemsOf: (change: Change) => ReadonlyArray<string>, without: ReadonlyArray<Feature> = [], sample?: Sample): Watched => {
  let writes: ReadonlyArray<OwnWrite> = [];
  let next: NextWrite | undefined;
  let played: ReadonlyArray<Played> = [];
  let misnamed: ReadonlyArray<string> = [];
  let isRefusing = false;
  let resting: Fiber.Fiber<void> | undefined;
  const heard = () => engine.known.events(engine.binding).length;
  const judging = (): Judging => ({ problemsOf, isWithout: (feature) => without.includes(feature), isOfTheService: causedBy(engine, self, played), ...(sample === undefined ? {} : { strangers: [sample.one, sample.two, sample.three].map(({ id }) => id), recipients: [sample.person] }) });
  const rest = Effect.suspend(() => {
    const before = resting;
    return Effect.andThen(before === undefined ? Effect.void : Fiber.interrupt(before), Effect.map(Effect.forkDetach(turnsOf(watch)), (fiber) => void (resting = fiber)));
  });
  const watching = (operation: OwnWrite["operation"], asked: Asking, asking: Effect.Effect<Answered>) =>
    Effect.suspend(() => {
      const { id, thread, messageId, authorId } = asked;
      const [after, began, wasRefusing] = [heard(), Date.now(), isRefusing];
      return Effect.tap(asking, (answer) =>
        Effect.suspend(() => {
          const own = next;
          next = undefined;
          const outcome = outcomeOf(answer);
          const before = own === undefined ? writes.findLast((write) => write.operation === operation && write.request === id && write.outcome !== "Rejected") : undefined;
          const said = own === undefined ? {} : saidOf(own);
          const isUntaken = (own !== undefined && !isTaking(own.ends)) || (wasRefusing && outcome !== "Submitted");
          const author = authorId === undefined ? {} : { author: authorId };
          writes = [...writes, before === undefined ? { operation, request: id, outcome, self, thread: thread.id, after, began, isUntaken, ...author, ...contentOf(asked), ...said, message: operation !== "post" ? messageId : isUntaken || outcome === "Rejected" ? undefined : own?.id } : { ...before, outcome }];
          if (hasOutcome(answer) && answer.json.request !== id) misnamed = [...misnamed, `${operation} ${id}: the answer names the write ${answer.json.request}, and only ${id} is right`];
          return rest;
        }),
      );
    });
  return {
    engine: {
      ...engine,
      get binding() {
        return engine.binding;
      },
      post: (request) => watching("post", request, engine.post(request)),
      edit: (request) => watching("edit", request, engine.edit(request)),
      delete: (request) => watching("delete", request, engine.delete(request)),
      findPost: (id) => Effect.tap(engine.findPost(id), () => rest),
    },
    stage: {
      ...stage,
      playUnnamed: stage.play,
      nameWrite: (request, { id, at }) => void (writes = writes.map((write) => (write.request === request ? { ...write, message: id, at } : write))),
      play: (happening) =>
        Effect.suspend(() => {
          played = [...played, { happening, after: heard() }];
          if (happening._tag === "NextWrite") next = happening;
          if (happening._tag === "TokenEnds") isRefusing = refusesAll.includes(happening.answer);
          if (happening._tag === "RenewalAnswered" || happening._tag === "SignedIn") isRefusing = false;
          return Effect.tap(stage.play(happening), () => (happening._tag === "NextWrite" ? Effect.void : rest));
        }),
    },
    rested: Effect.suspend(() => (resting === undefined ? Effect.void : Effect.asVoid(Fiber.await(resting)))),
    problems: (limit) => Effect.map(isSoon(() => hiddenWrites(engine, writes, judging()).length === 0, limit), () => [...misnamed, ...writeProblems(engine, writes, judging()), ...sharedOccurrences(engine), ...shownLocators(engine)]),
    extras: () => {
      const held = judging();
      return toldIn(engine).filter((told) => held.isOfTheService?.(told) !== true && !isOfAWrite(engine, writes, told, held)).map(uncaused);
    },
  };
};
