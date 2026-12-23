import type { Schema } from "effect";
import type { Inputs } from "./routes.ts";

const drafts = new Map<string, Inputs>();

export const draftOf = (location: string, linked: Inputs): Inputs => drafts.get(location) ?? linked;

export const keepDraft = (location: string, inputs: Inputs) => {
  drafts.set(location, inputs);
};

export type Submission = { readonly tool: string; readonly form: string; readonly account: string; readonly input: Schema.JsonObject; readonly intentId: string | undefined; readonly state: "first" | "open" | "refused" };

const unresolved = new Map<string, Submission>();

const formOf = (fields: Inputs) => {
  const grouped = new Map<string, ReadonlyArray<string>>();
  for (const [key, value] of fields) if (value !== "") grouped.set(key, [...(grouped.get(key) ?? []), value]);
  return JSON.stringify([...grouped].sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)));
};

const keyOf = ({ tool, account, form }: Pick<Submission, "tool" | "account" | "form">) => JSON.stringify([tool, account, form]);

export const changeOf = (tool: string, account: string, fields: Inputs) => keyOf({ tool, account, form: formOf(fields) });

export const keepSubmission = (submission: Submission) => {
  const key = keyOf(submission);
  unresolved.delete(key);
  if (submission.intentId !== undefined) unresolved.set(key, submission);
};

export const heldSubmission = (tool: string, account: string, fields: Inputs) => unresolved.get(changeOf(tool, account, fields)) ?? null;

export const newSubmission = (tool: string, account: string, fields: Inputs, input: Schema.JsonObject, intentId: string | undefined): Submission => ({ tool, form: formOf(fields), account, input, intentId, state: "first" });

export const resubmitted = (held: Submission): Submission => ({ ...held, state: held.state === "refused" ? "first" : "open" });

export const openAccount = (tool: string, fields: Inputs) => {
  const form = formOf(fields);
  return [...unresolved.values()].filter((submission) => submission.tool === tool && submission.form === form && submission.state !== "refused").at(-1)?.account ?? null;
};

export const failed = (submission: Submission, unclear: boolean) => {
  const key = keyOf(submission);
  if (unresolved.get(key) === submission) unresolved.set(key, { ...submission, state: submission.state === "first" && !unclear ? "refused" : "open" });
};

export const answered = (submission: Submission) => {
  const key = keyOf(submission);
  if (unresolved.get(key) === submission) unresolved.delete(key);
};
