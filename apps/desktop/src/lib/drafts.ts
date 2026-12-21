import type { Schema } from "effect";
import type { Inputs } from "./routes.ts";

const drafts = new Map<string, Inputs>();

export const draftOf = (location: string, linked: Inputs): Inputs => drafts.get(location) ?? linked;

export const keepDraft = (location: string, inputs: Inputs) => {
  drafts.set(location, inputs);
};

type Submission = { readonly account: string; readonly form: string; readonly input: Schema.JsonObject; readonly intentId: string | undefined };

const submissions = new Map<string, Submission>();

const formOf = (fields: Inputs) => JSON.stringify(fields.filter(([, value]) => value !== ""));

export const submissionFor = (location: string, account: string, fields: Inputs, input: Schema.JsonObject, intent: () => string | undefined): Submission => {
  const form = formOf(fields);
  const open = submissions.get(location);
  if (open?.intentId !== undefined && open.account === account && open.form === form) return open;
  const next = { account, form, input, intentId: intent() };
  submissions.set(location, next);
  return next;
};

export const openAccount = (location: string) => submissions.get(location)?.account ?? null;

export const answered = (location: string, submission: Submission) => {
  if (submissions.get(location) === submission) submissions.delete(location);
};
