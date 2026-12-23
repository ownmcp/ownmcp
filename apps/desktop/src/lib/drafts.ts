import { Effect, type Schema } from "effect";
import { Digest } from "effect/crypto";
import type { Inputs } from "./routes.ts";
import { loadSubmissions, saveSubmissions, type Stored } from "./submissions.ts";

const drafts = new Map<string, Inputs>();

export const draftOf = (location: string, linked: Inputs): Inputs => drafts.get(location) ?? linked;

export const keepDraft = (location: string, inputs: Inputs) => {
  drafts.set(location, inputs);
};

export type Submission = {
  readonly tool: string;
  readonly form: string;
  readonly account: string;
  readonly input: Schema.JsonObject;
  readonly intentId: string | undefined;
  readonly state: "first" | "open" | "refused" | "arrived";
  readonly at: number;
};

type Change = Pick<Submission, "tool" | "account" | "form">;

const digests = Effect.runSync(Effect.provide(Digest.Digest, Digest.layerWebCrypto));

const digestOf = (intentId: string, { tool, form }: Omit<Change, "account">) => Effect.runSync(digests.digestHex(Digest.md5, new TextEncoder().encode(JSON.stringify([intentId, tool, form]))));

const unresolved = new Map<string, Submission>();

let earlier = loadSubmissions();

type Known = { readonly listed: ReadonlySet<string>; readonly connected: ReadonlySet<string> };

let known: Known | null = null;

const persist = () =>
  saveSubmissions([
    ...earlier,
    ...[...unresolved.values()].flatMap(({ tool, form, account, intentId, state, at }): ReadonlyArray<Stored> =>
      intentId === undefined || state === "arrived" || known?.listed.has(account) === false ? [] : [{ digest: digestOf(intentId, { tool, form }), account, intentId, state, at }],
    ),
  ]);

persist();

export const confirmAccounts = (accounts: Known) => {
  known = accounts;
  earlier = earlier.filter(({ account }) => accounts.listed.has(account));
  persist();
};

const formOf = (fields: Inputs) => {
  const grouped = new Map<string, ReadonlyArray<string>>();
  for (const [key, value] of fields) if (value !== "") grouped.set(key, [...(grouped.get(key) ?? []), value]);
  return JSON.stringify([...grouped].sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)));
};

const keyOf = ({ tool, account, form }: Change) => JSON.stringify([tool, account, form]);

const names = (stored: Stored, change: Change) => stored.account === change.account && stored.digest === digestOf(stored.intentId, change);

export const changeOf = (tool: string, account: string, fields: Inputs) => keyOf({ tool, account, form: formOf(fields) });

export const keepSubmission = (submission: Submission) => {
  const key = keyOf(submission);
  earlier = earlier.filter((stored) => !names(stored, submission));
  unresolved.delete(key);
  if (submission.intentId !== undefined) unresolved.set(key, submission);
  persist();
};

export const newSubmission = (tool: string, account: string, fields: Inputs, input: Schema.JsonObject, intentId: string | undefined): Submission => ({ tool, form: formOf(fields), account, input, intentId, state: "first", at: Date.now() });

export const heldSubmission = (tool: string, account: string, fields: Inputs, input: Schema.JsonObject): Submission | null => {
  const change = { tool, account, form: formOf(fields) };
  const held = unresolved.get(keyOf(change));
  if (held !== undefined) return held;
  const stored = earlier.findLast((stored) => names(stored, change));
  return stored === undefined ? null : { ...change, input, intentId: stored.intentId, state: stored.state, at: stored.at };
};

export const resubmitted = (held: Submission): Submission => ({ ...held, state: held.state === "refused" ? "first" : "open", at: Date.now() });

export const openAccount = (tool: string, fields: Inputs) => {
  const form = formOf(fields);
  const held = [...unresolved.values()].findLast((submission) => submission.tool === tool && submission.form === form && submission.state !== "refused");
  if (held !== undefined || known === null) return held?.account ?? null;
  const { connected } = known;
  return earlier.findLast((stored) => stored.state !== "refused" && connected.has(stored.account) && names(stored, { tool, form, account: stored.account }))?.account ?? null;
};

export const failed = (submission: Submission, unclear: boolean) => {
  const key = keyOf(submission);
  if (unresolved.get(key) !== submission) return;
  unresolved.set(key, { ...submission, state: submission.state === "first" && !unclear ? "refused" : "open" });
  persist();
};

export const arrived = (submission: Submission) => {
  const key = keyOf(submission);
  if (unresolved.get(key) !== submission) return;
  unresolved.set(key, { ...submission, state: "arrived" });
  persist();
};

export const answered = (submission: Submission) => {
  const key = keyOf(submission);
  if (unresolved.get(key) !== submission) return;
  unresolved.delete(key);
  persist();
};
