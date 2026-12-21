import type { Schema } from "effect";
import type { Inputs } from "./routes.ts";

const drafts = new Map<string, Inputs>();

export const draftOf = (location: string, linked: Inputs): Inputs => drafts.get(location) ?? linked;

export const keepDraft = (location: string, inputs: Inputs) => {
  drafts.set(location, inputs);
};

type Submission = { readonly account: string; readonly input: Schema.JsonObject; readonly intentId: string | undefined };

const submissions = new Map<string, Submission>();

const same = (submission: Submission, account: string, input: Schema.JsonObject) => submission.account === account && JSON.stringify(submission.input) === JSON.stringify(input);

export const submissionFor = (location: string, account: string, input: Schema.JsonObject, intent: () => string | undefined): Submission => {
  const open = submissions.get(location);
  if (open !== undefined && same(open, account, input)) return open;
  const next = { account, input, intentId: intent() };
  submissions.set(location, next);
  return next;
};

export const openAccount = (location: string) => submissions.get(location)?.account ?? null;

export const answered = (location: string, submission: Submission) => {
  if (submissions.get(location) === submission) submissions.delete(location);
};
