import { type Duration, Effect, Schema } from "effect";
import type { Answered, Engine } from "../apps/engine/test/bridge/harness.ts";
import { hiddenWrites, type OwnWrite, writeProblems } from "../apps/engine/test/bridge/own-writes.ts";
import type { Stage } from "../fixtures/chat/case.ts";
import type { Happening } from "../fixtures/chat/happening.ts";
import type { Change } from "../packages/bridge-sdk/connect.ts";
import { isSoon } from "./bridge-conformance-files.ts";

export interface Watched {
  readonly engine: Engine;
  readonly stage: Stage;
  readonly problems: (limit: Duration.Duration) => Effect.Effect<ReadonlyArray<string>>;
}

type NextWrite = Extract<Happening, { readonly _tag: "NextWrite" }>;

const hasOutcome = Schema.is(Schema.Struct({ json: Schema.Struct({ _tag: Schema.Literals(["Submitted", "Rejected", "Unknown"]) }) }));

const outcomeOf = (answer: Answered): OwnWrite["outcome"] => (hasOutcome(answer) ? answer.json._tag : "Unknown");

const saidOf = ({ id, at, hides, until }: NextWrite) => ({ message: id, ...(at === undefined ? {} : { at }), ...(hides === undefined ? {} : { expires: until === undefined ? {} : { until } }) });

export const watchedWrites = (engine: Engine, stage: Stage, self: string, problemsOf: (change: Change) => ReadonlyArray<string>): Watched => {
  const writes: Array<OwnWrite> = [];
  let next: NextWrite | undefined;
  const watching = (operation: OwnWrite["operation"], { id, thread, messageId }: { readonly id: string; readonly thread: { readonly id: string }; readonly messageId?: string }, asking: Effect.Effect<Answered>) =>
    Effect.suspend(() => {
      const after = engine.known.events(engine.binding).length;
      return Effect.tap(asking, (answer) =>
        Effect.sync(() => {
          const said = operation === "post" && next !== undefined ? saidOf(next) : { message: messageId };
          next = undefined;
          writes.push({ operation, request: id, outcome: outcomeOf(answer), self, thread: thread.id, after, ...said });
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
          if (happening._tag === "NextWrite") next = happening;
          return stage.play(happening);
        }),
    },
    problems: (limit) => Effect.map(isSoon(() => hiddenWrites(engine, writes).length === 0, limit), () => writeProblems(engine, writes, problemsOf)),
  };
};
