import { type Duration, Effect, Schema } from "effect";
import type { Answered, Engine } from "../apps/engine/test/bridge/harness.ts";
import { hiddenWrites, type OwnWrite, writeProblems } from "../apps/engine/test/bridge/own-writes.ts";
import type { Stage } from "../fixtures/chat/case.ts";
import { type Happening, isTaking } from "../fixtures/chat/happening.ts";
import type { Change } from "../packages/bridge-sdk/connect.ts";
import { isSoon } from "./bridge-conformance-files.ts";
import { type Played, uncausedEvents } from "./bridge-conformance-told.ts";

export interface Watched {
  readonly engine: Engine;
  readonly stage: Stage;
  readonly problems: (limit: Duration.Duration) => Effect.Effect<ReadonlyArray<string>>;
  readonly extras: () => ReadonlyArray<string>;
}

type NextWrite = Extract<Happening, { readonly _tag: "NextWrite" }>;

const hasOutcome = Schema.is(Schema.Struct({ json: Schema.Struct({ _tag: Schema.Literals(["Submitted", "Rejected", "Unknown"]) }) }));

const outcomeOf = (answer: Answered): OwnWrite["outcome"] => (hasOutcome(answer) ? answer.json._tag : "Unknown");

const saidOf = ({ id, at, hides, until }: NextWrite) => ({ message: id, ...(at === undefined ? {} : { at }), ...(hides === undefined ? {} : { expires: until === undefined ? {} : { until } }) });

export const watchedWrites = (engine: Engine, stage: Stage, self: string, problemsOf: (change: Change) => ReadonlyArray<string>, strangers: ReadonlyArray<string> = []): Watched => {
  let writes: ReadonlyArray<OwnWrite> = [];
  let next: NextWrite | undefined;
  let played: ReadonlyArray<Played> = [];
  const heard = () => engine.known.events(engine.binding).length;
  const watching = (operation: OwnWrite["operation"], { id, thread, messageId, authorId }: { readonly id: string; readonly thread: { readonly id: string }; readonly messageId?: string; readonly authorId?: string | null }, asking: Effect.Effect<Answered>) =>
    Effect.suspend(() => {
      const [after, began] = [heard(), Date.now()];
      return Effect.tap(asking, (answer) =>
        Effect.sync(() => {
          const own = next;
          next = undefined;
          const before = own === undefined ? writes.findLast((write) => write.operation === operation && write.request === id && write.outcome !== "Rejected") : undefined;
          const said = operation === "post" && own !== undefined ? saidOf(own) : { message: messageId };
          const isUntaken = own !== undefined && !isTaking(own.ends);
          writes = [...writes, before === undefined ? { operation, request: id, outcome: outcomeOf(answer), self, thread: thread.id, after, began, isUntaken, ...(authorId === undefined ? {} : { author: authorId }), ...said } : { ...before, outcome: outcomeOf(answer) }];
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
    },
    stage: {
      ...stage,
      play: (happening) =>
        Effect.suspend(() => {
          played = [...played, { happening, after: heard() }];
          if (happening._tag === "NextWrite") next = happening;
          else if (happening._tag !== "NextLookup") writes = writes.map((write) => ({ until: heard(), ...write }));
          return stage.play(happening);
        }),
    },
    problems: (limit) => Effect.map(isSoon(() => hiddenWrites(engine, writes).length === 0, limit), () => writeProblems(engine, writes, problemsOf)),
    extras: () => uncausedEvents(engine, self, writes, played, strangers),
  };
};
