import type { AttemptState } from "@ownmcp.dev/contracts/attempt";
import type { CatalogError } from "@ownmcp.dev/contracts/errors";
import { Receipt } from "@ownmcp.dev/core/tool";
import { DateTime, Effect, Result, Schema } from "effect";
import { answered, arrived, failed, heldSubmission, keepSubmission, naming, newSubmission, resubmitted, type Submission } from "$lib/drafts.ts";
import { engine } from "$lib/shell.ts";
import { mayHaveArrived } from "./catalog.ts";
import { inTurnResult } from "./pages/reads.ts";
import type { Inputs } from "./routes.ts";

export type Change = { readonly key: string; readonly tool: string; readonly account: string; readonly fields: Inputs; readonly input: Schema.JsonObject };

export const Knowledge = Schema.Literals(["arrived", "sent", "unknown", "copyUnknown", "pending"]);

export const Shown = Schema.Struct({ attempt: Schema.NullOr(Schema.String), knowledge: Knowledge });

export const Told = Schema.Struct({ ...Shown.fields, until: Schema.NullOr(Schema.Number) });

type Told = typeof Told.Type;

type Known = { readonly _tag: "Known"; readonly told: Told };

type Refused = { readonly _tag: "Refused"; readonly error: CatalogError; readonly again: typeof Shown.Type | null };

export type Ending = Known | Refused | { readonly _tag: "Answered"; readonly result: Schema.Json };

const isReceipt = Schema.is(Receipt);

const known = (knowledge: Told["knowledge"], attempt: string | null, until?: DateTime.Utc): Known => {
  const at = until === undefined ? 0 : DateTime.toEpochMillis(until);
  return { _tag: "Known", told: { knowledge, attempt, until: at > Date.now() ? at : null } };
};

const refusal = (error: CatalogError, again: Refused["again"] = null): Refused => ({ _tag: "Refused", error, again });

const namesNoAttempt = (error: CatalogError) => error._tag === "InputInvalid" && error.paths?.includes("/repeatOf") === true;

const fresh = ({ key, account, fields, input }: Change) => newSubmission(key, account, fields, input, crypto.randomUUID());

const standing = (submission: Submission, state: AttemptState): Known | "absent" | "over" => {
  switch (state.state) {
    case "committed":
      arrived(naming(submission, state.receipt));
      return known("arrived", state.receipt);
    case "maybe_committed":
      naming(submission, state.attemptId);
      return known("unknown", state.attemptId, state.until);
    case "pending":
      naming(submission, state.attemptId);
      return known("pending", state.attemptId);
    case "absent":
      return "absent";
    case "not_sent":
    case "rejected":
      return "over";
  }
};

const look = ({ tool, account }: Change, submission: Submission) => {
  const { attempt, intentId } = submission;
  const request = attempt !== undefined ? { attemptId: attempt } : { tool, account, intentId: intentId ?? "" };
  return Effect.map(
    inTurnResult(Effect.scoped(Effect.flatMap(engine, (client) => client["attempt show"](request)))),
    Result.match({ onFailure: (error) => refusal(error), onSuccess: (state) => standing(submission, state) }),
  );
};

const unclear = ({ attempt }: Submission, error?: CatalogError): Ending => (error === undefined || mayHaveArrived(error) ? known("unknown", attempt ?? null) : refusal(error));

const ask = ({ tool, account }: Change, submission: Submission, repeatOf: string | undefined) => {
  const { intentId, input } = submission;
  const control = repeatOf !== undefined ? { repeatOf } : intentId === undefined ? {} : { intentId };
  const call = Effect.scoped(
    Effect.flatMap(engine, (client) => {
      keepSubmission(submission);
      return client["catalog call"]({ tool, account, input, ...control });
    }),
  );
  return Effect.map(
    inTurnResult(call),
    Result.match({
      onFailure: (error): Result.Result<Ending | null, CatalogError> => {
        if (error._tag === "AttemptOpen") {
          naming(submission, error.attempt);
          return Result.succeed(known("unknown", error.attempt, error.until));
        }
        if (error._tag === "AttemptHeld" && error.reason === "sent") {
          if (repeatOf === undefined) answered(submission);
          else arrived(submission);
          return Result.succeed(known("sent", error.attempt));
        }
        if (!namesNoAttempt(error) && (error._tag !== "AttemptRejected" || repeatOf !== undefined)) return Result.fail(error);
        answered(submission);
        return Result.succeed(null);
      },
      onSuccess: ({ result, attemptId }): Result.Result<Ending | null, CatalogError> => {
        if (intentId !== undefined && attemptId === undefined && isReceipt(result)) {
          arrived(naming(submission, result.duplicateOf));
          return Result.succeed(known("arrived", result.duplicateOf));
        }
        answered(submission);
        return Result.succeed({ _tag: "Answered", result });
      },
    }),
  );
};

const lost = (change: Change, submission: Submission) => Effect.map(look(change, submission), (found) => (typeof found === "object" && found._tag === "Known" ? found : unclear(submission)));

const send = (change: Change, submission: Submission) =>
  Effect.gen(function* () {
    const first = yield* ask(change, submission, undefined);
    if (Result.isSuccess(first)) return first.success;
    const isUnclear = submission.intentId !== undefined && mayHaveArrived(first.failure);
    const last = isUnclear ? yield* ask(change, submission, undefined) : first;
    if (Result.isSuccess(last)) return last.success ?? refusal(first.failure);
    failed(submission, isUnclear);
    const kept = heldSubmission(change.key, change.account, change.fields, change.input);
    return isUnclear && kept !== null && kept.state !== "refused" ? yield* lost(change, kept) : refusal(first.failure);
  });

const sendFirst = (change: Change, submission = fresh(change)) => Effect.map(send(change, submission), (ending) => ending ?? refusal({ _tag: "AttemptRejected" }));

const isSent = (ending: Ending | null, attempt: string) => ending?._tag === "Known" && ending.told.knowledge === "sent" && ending.told.attempt === attempt;

const sendCopy = (change: Change, held: Submission, attempt: string, wasTold: boolean) =>
  Effect.gen(function* () {
    const submission: Submission = { ...resubmitted(held), state: "open", attempt };
    const first = yield* ask(change, submission, attempt);
    const copy = wasTold && Result.isSuccess(first) && isSent(first.success, attempt) ? yield* ask(change, submission, attempt) : first;
    if (Result.isSuccess(copy)) return copy.success ?? (yield* sendFirst(change));
    if (mayHaveArrived(copy.failure)) return wasTold ? known("copyUnknown", attempt) : yield* lost(change, submission);
    if (wasTold) answered(submission);
    return refusal(copy.failure, { attempt, knowledge: wasTold ? "sent" : "unknown" });
  });

export const resume = (change: Change, held: Submission) =>
  held.attempt === undefined
    ? send(change, resubmitted(held))
    : Effect.map(look(change, held), (found): Ending | null => {
        if (found === "over") answered(held);
        if (typeof found === "string") return found === "over" ? null : unclear(held);
        return found._tag === "Refused" ? unclear(held, found.error) : found;
      });

export const submit = (change: Change, isJournaled: boolean) => sendFirst(change, isJournaled ? undefined : newSubmission(change.key, change.account, change.fields, change.input, undefined));

export const repeat = (change: Change, { attempt, knowledge }: typeof Shown.Type) =>
  Effect.gen(function* () {
    const held = heldSubmission(change.key, change.account, change.fields, change.input) ?? fresh(change);
    if (attempt !== null && (knowledge === "arrived" || knowledge === "sent" || knowledge === "copyUnknown")) return yield* sendCopy(change, held, attempt, true);
    const submission: Submission = attempt === null || held.attempt === attempt ? held : { ...held, attempt };
    const found = yield* look(change, submission);
    if (found === "over") {
      answered(held);
      return yield* sendFirst(change);
    }
    if (found === "absent") return yield* submission.attempt === undefined ? sendFirst(change, resubmitted(held)) : sendCopy(change, submission, submission.attempt, false);
    if (found._tag === "Refused") return unclear(submission, found.error);
    const { told } = found;
    if (told.knowledge === "arrived") return { ...found, told: { ...told, knowledge: "sent" } } satisfies Ending;
    return told.knowledge !== "unknown" || told.attempt === null || told.until !== null ? found : yield* sendCopy(change, submission, told.attempt, false);
  });

export const lookAgain = (change: Change) =>
  Effect.gen(function* () {
    const held = heldSubmission(change.key, change.account, change.fields, change.input);
    const found = held === null ? "absent" : yield* look(change, held);
    const attempt = held?.attempt ?? null;
    if (typeof found === "string") return { knowledge: "unknown", attempt, until: null } satisfies Told;
    return found._tag === "Known" ? found.told : ({ knowledge: "pending", attempt, until: null } satisfies Told);
  });
