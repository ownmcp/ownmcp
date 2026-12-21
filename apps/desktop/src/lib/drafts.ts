import type { Schema } from "effect";
import type { Inputs } from "./routes.ts";

const drafts = new Map<string, Inputs>();

export const draftOf = (location: string, linked: Inputs): Inputs => drafts.get(location) ?? linked;

export const keepDraft = (location: string, inputs: Inputs) => {
  drafts.set(location, inputs);
};

type Submission = { readonly tool: string; readonly key: string; readonly account: string; readonly input: Schema.JsonObject; readonly intentId: string | undefined };

const unresolved = new Map<string, Submission>();

const latest = new Map<string, Submission>();

const formOf = (fields: Inputs) => {
  const grouped = new Map<string, ReadonlyArray<string>>();
  for (const [key, value] of fields) if (value !== "") grouped.set(key, [...(grouped.get(key) ?? []), value]);
  return JSON.stringify([...grouped].sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)));
};

export const submissionFor = (tool: string, account: string, fields: Inputs, input: Schema.JsonObject, intent: () => string | undefined): Submission => {
  const key = JSON.stringify([tool, account, formOf(fields)]);
  const submission = unresolved.get(key) ?? { tool, key, account, input, intentId: intent() };
  if (submission.intentId !== undefined) unresolved.set(key, submission);
  latest.set(tool, submission);
  return submission;
};

export const openAccount = (tool: string) => latest.get(tool)?.account ?? null;

export const answered = (submission: Submission) => {
  if (unresolved.get(submission.key) === submission) unresolved.delete(submission.key);
  if (latest.get(submission.tool) === submission) latest.delete(submission.tool);
};
