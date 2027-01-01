import { type Duration, Effect } from "effect";
import type { Answered, Engine } from "../apps/engine/test/bridge/harness.ts";
import { clashingLinks, hiddenWrites, type OwnWrite } from "../apps/engine/test/bridge/own-writes.ts";
import type { Stage } from "../fixtures/chat/case.ts";
import type { Happening } from "../fixtures/chat/happening.ts";
import { isObject, isSoon } from "./bridge-conformance-files.ts";

export interface Watched {
  readonly engine: Engine;
  readonly stage: Stage;
  readonly problems: (limit: Duration.Duration) => Effect.Effect<ReadonlyArray<string>>;
}

const isSubmitted = (answer: Answered) => "json" in answer && isObject(answer.json) && answer.json["_tag"] === "Submitted";

export const watchedWrites = (engine: Engine, stage: Stage): Watched => {
  const writes: Array<OwnWrite> = [];
  let next: Extract<Happening, { readonly _tag: "NextWrite" }> | undefined;
  const watching = (operation: OwnWrite["operation"], { id, thread, messageId }: { readonly id: string; readonly thread: { readonly id: string }; readonly messageId?: string }, asking: Effect.Effect<Answered>) =>
    Effect.suspend(() => {
      const after = engine.known.events(engine.binding).length;
      return Effect.tap(asking, (answer) =>
        Effect.sync(() => {
          const message = messageId ?? (next?.ends === "accepted" ? next.id : undefined);
          next = undefined;
          if (isSubmitted(answer) && message !== undefined) writes.push({ operation, request: id, thread: thread.id, message, after });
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
    problems: (limit) => Effect.map(isSoon(() => hiddenWrites(engine, writes).length === 0, limit), () => [...hiddenWrites(engine, writes), ...clashingLinks(engine)]),
  };
};
