import type { Schema } from "effect";
import type { Inputs } from "./routes.ts";

const drafts = new Map<string, Inputs>();

export const draftOf = (location: string, linked: Inputs): Inputs => drafts.get(location) ?? linked;

export const keepDraft = (location: string, inputs: Inputs) => {
  drafts.set(location, inputs);
};

type Submission = { readonly account: string; readonly form: string; readonly input: Schema.JsonObject; readonly intentId: string | undefined };

const submissions = new Map<string, Submission>();

const formOf = (fields: Inputs) => {
  const grouped = new Map<string, ReadonlyArray<string>>();
  for (const [key, value] of fields) if (value !== "") grouped.set(key, [...(grouped.get(key) ?? []), value]);
  return JSON.stringify([...grouped].sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)));
};

export const submissionFor = (tool: string, account: string, fields: Inputs, input: Schema.JsonObject, intent: () => string | undefined): Submission => {
  const form = formOf(fields);
  const open = submissions.get(tool);
  if (open?.intentId !== undefined && open.account === account && open.form === form) return open;
  const next = { account, form, input, intentId: intent() };
  submissions.set(tool, next);
  return next;
};

export const openAccount = (tool: string) => submissions.get(tool)?.account ?? null;

export const answered = (tool: string, submission: Submission) => {
  if (submissions.get(tool) === submission) submissions.delete(tool);
};
