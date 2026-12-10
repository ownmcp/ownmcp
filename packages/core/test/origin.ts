import { Effect } from "effect";
import { type Executor, type ExecutorFailure, ReplyLost, type SessionReply, type SessionRequest } from "../executor.ts";

export type Answer = SessionReply | ExecutorFailure | "lost";

export interface Sent {
  readonly effect: "read" | "write";
  readonly request: SessionRequest;
}

export const ok = (body: string): SessionReply => ({ status: 200, headers: {}, body });

export const makeOrigin = (answer: (sent: Sent) => Answer) => {
  const sent: Sent[] = [];
  const reply = (entry: Sent) =>
    Effect.suspend(() => {
      sent.push(entry);
      const answered = answer(entry);
      if (answered === "lost") return Effect.fail(new ReplyLost({ operation: entry.request.operation }));
      return "_tag" in answered ? Effect.fail(answered) : Effect.succeed(answered);
    });
  const executor: Executor = {
    prepare: () => Effect.void,
    read: (request) => reply({ effect: "read", request }),
    write: (request) => reply({ effect: "write", request }),
  };
  return {
    executor,
    sent: () => [...sent],
    mutations: () => sent.filter(({ effect }) => effect === "write").length,
  };
};
