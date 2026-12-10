import { Effect } from "effect";
import { type SessionRequest, SessionExecutor } from "../executor.ts";
import type { Admission, Budget, Journal, Outcome } from "../journal.ts";

export const writeCall = (journal: Journal, budget: Budget, admission: Admission, request: SessionRequest) =>
  Effect.gen(function* () {
    const entry = yield* journal.admit(budget, admission);
    if (entry._tag === "Duplicate") return { tag: entry._tag, claim: entry.claim.id, outcome: entry.claim.outcome, duplicateOf: entry.claim.id };
    const executor = yield* SessionExecutor;
    const reply = yield* journal.handoff(entry.claim.id, executor.write(request)).pipe(Effect.catchTag("ReplyLost", () => Effect.succeed(undefined)));
    const outcome: Exclude<Outcome, "not_sent"> =
      reply === undefined ? "maybe_committed" : reply.status < 300 ? "committed" : reply.headers["x-effect"] === "none" ? "rejected" : "maybe_committed";
    yield* journal.settle(entry.claim.id, { outcome });
    yield* journal.record({
      account: admission.account,
      operation: admission.operation,
      requests: admission.requests,
      result: outcome === "committed" ? "succeeded" : outcome === "rejected" ? "platformRefused" : "outcomeUnknown",
    });
    return { tag: entry._tag, claim: entry.claim.id, outcome, duplicateOf: undefined };
  });
