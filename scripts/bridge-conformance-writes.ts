import { type Duration, Effect, Schema } from "effect";
import type { Answered, Engine } from "../apps/engine/test/bridge/harness.ts";
import { extraEvents, hiddenWrites, type OwnWrite, type Sent, writeProblems } from "../apps/engine/test/bridge/own-writes.ts";
import { messagesOf, type Stage } from "../fixtures/chat/case.ts";
import { type Happening, isTaking } from "../fixtures/chat/happening.ts";
import type { Change } from "../packages/bridge-sdk/connect.ts";
import { isSoon } from "./bridge-conformance-files.ts";

export interface Watched {
  readonly engine: Engine;
  readonly stage: Stage;
  readonly problems: (limit: Duration.Duration) => Effect.Effect<ReadonlyArray<string>>;
  readonly extras: () => ReadonlyArray<string>;
}

type NextWrite = Extract<Happening, { readonly _tag: "NextWrite" }>;

const hasOutcome = Schema.is(Schema.Struct({ json: Schema.Struct({ _tag: Schema.Literals(["Submitted", "Rejected", "Unknown"]) }) }));

const outcomeOf = (answer: Answered): OwnWrite["outcome"] => (hasOutcome(answer) ? answer.json._tag : "Unknown");

const sentBy = (happening: Happening): ReadonlyArray<Omit<Sent, "after">> => {
  if (happening._tag === "MessageChanged") return [{ operation: "edit", message: happening.id }];
  return happening._tag === "MessageGone" ? [{ operation: "delete", message: happening.id }] : messagesOf(happening).map(({ id }) => ({ operation: "post", message: id }));
};

const saidOf = ({ id, at, hides, until }: NextWrite) => ({ message: id, ...(at === undefined ? {} : { at }), ...(hides === undefined ? {} : { expires: until === undefined ? {} : { until } }) });

export const watchedWrites = (engine: Engine, stage: Stage, self: string, problemsOf: (change: Change) => ReadonlyArray<string>): Watched => {
  let writes: ReadonlyArray<OwnWrite> = [];
  let next: NextWrite | undefined;
  let sent: ReadonlyArray<Sent> = [];
  const heard = () => engine.known.events(engine.binding).length;
  const watching = (operation: OwnWrite["operation"], { id, thread, messageId, authorId }: { readonly id: string; readonly thread: { readonly id: string }; readonly messageId?: string; readonly authorId?: string | null }, asking: Effect.Effect<Answered>) =>
    Effect.suspend(() => {
      const [after, began] = [heard(), Date.now()];
      return Effect.tap(asking, (answer) =>
        Effect.sync(() => {
          const before = next === undefined ? writes.findLast((write) => write.operation === operation && write.request === id && write.outcome !== "Rejected") : undefined;
          const said = operation === "post" && next !== undefined ? saidOf(next) : { message: messageId };
          const isUntaken = next !== undefined && !isTaking(next.ends);
          next = undefined;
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
          sent = [...sent, ...sentBy(happening).map((one) => ({ ...one, after: heard() }))];
          if (happening._tag === "NextWrite") next = happening;
          else if (happening._tag !== "NextLookup") writes = writes.map((write) => ({ until: heard(), ...write }));
          return stage.play(happening);
        }),
    },
    problems: (limit) => Effect.map(isSoon(() => hiddenWrites(engine, writes).length === 0, limit), () => writeProblems(engine, writes, problemsOf)),
    extras: () => extraEvents(engine, writes, sent),
  };
};
