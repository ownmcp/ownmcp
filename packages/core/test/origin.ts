import { Effect } from "effect";
import { type Executor, ReplyLost, type SessionReply, type SessionRequest } from "../executor.ts";

export type Answer = SessionReply | "lost";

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
      return answered === "lost" ? Effect.fail(new ReplyLost({ operation: entry.request.operation })) : Effect.succeed(answered);
    });
  const executor: Executor = {
    read: (request) => reply({ effect: "read", request }),
    write: (request) => reply({ effect: "write", request }),
  };
  return {
    executor,
    sent: () => [...sent],
    mutations: () => sent.filter(({ effect }) => effect === "write").length,
  };
};
