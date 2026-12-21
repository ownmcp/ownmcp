import type { Schema } from "effect";
import type { Inputs } from "./routes.ts";

const drafts = new Map<string, Inputs>();

export const draftOf = (location: string, linked: Inputs): Inputs => drafts.get(location) ?? linked;

export const keepDraft = (location: string, inputs: Inputs) => {
  drafts.set(location, inputs);
};

type Submission = { readonly tool: string; readonly form: string; readonly account: string; readonly input: Schema.JsonObject; readonly intentId: string | undefined };

const unresolved = new Map<string, Submission>();

const formOf = (fields: Inputs) => {
  const grouped = new Map<string, ReadonlyArray<string>>();
  for (const [key, value] of fields) if (value !== "") grouped.set(key, [...(grouped.get(key) ?? []), value]);
  return JSON.stringify([...grouped].sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)));
};

const keyOf = ({ tool, account, form }: Pick<Submission, "tool" | "account" | "form">) => JSON.stringify([tool, account, form]);

export const submissionFor = (tool: string, account: string, fields: Inputs, input: Schema.JsonObject, intent: () => string | undefined): Submission => {
  const form = formOf(fields);
  const key = keyOf({ tool, account, form });
  const submission = unresolved.get(key) ?? { tool, form, account, input, intentId: intent() };
  unresolved.delete(key);
  if (submission.intentId !== undefined) unresolved.set(key, submission);
  return submission;
};

export const openAccount = (tool: string, fields: Inputs) => {
  const form = formOf(fields);
  const open = [...unresolved.values()].filter((submission) => submission.tool === tool).reverse();
  return (open.find((submission) => submission.form === form) ?? open[0])?.account ?? null;
};

export const answered = (submission: Submission) => {
  const key = keyOf(submission);
  if (unresolved.get(key) === submission) unresolved.delete(key);
};
