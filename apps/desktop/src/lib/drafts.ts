import { Effect, type Schema } from "effect";
import { Digest } from "effect/crypto";
import type { Inputs } from "./routes.ts";
import { loadSubmissions, saveSubmissions, type Stored } from "./submissions.ts";

export type Submission = {
  readonly tool: string;
  readonly form: string;
  readonly account: string;
  readonly input: Schema.JsonObject;
  readonly intentId: string | undefined;
  readonly attempt?: string;
  readonly state: "first" | "open" | "refused" | "arrived";
  readonly at: number;
};

type Change = Pick<Submission, "tool" | "account" | "form">;

const digests = Effect.runSync(Effect.provide(Digest.Digest, Digest.layerWebCrypto));

const digestOf = (intentId: string, { tool, form }: Omit<Change, "account">) => Effect.runSync(digests.digestHex(Digest.md5, new TextEncoder().encode(JSON.stringify([intentId, tool, form]))));

type Known = { readonly listed: ReadonlySet<string>; readonly connected: ReadonlySet<string> };

const formOf = (fields: Inputs) => {
  const grouped = new Map<string, ReadonlyArray<string>>();
  for (const [key, value] of fields) if (value !== "") grouped.set(key, [...(grouped.get(key) ?? []), value]);
  return JSON.stringify([...grouped].sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)));
};

const keyOf = ({ tool, account, form }: Change) => JSON.stringify([tool, account, form]);

const attemptIn = ({ attempt }: { readonly attempt?: string }) => (attempt === undefined ? {} : { attempt });

const names = (stored: Stored, change: Change) => stored.account === change.account && stored.digest === digestOf(stored.intentId, change);

export const changeOf = (tool: string, account: string, fields: Inputs) => keyOf({ tool, account, form: formOf(fields) });

export const newSubmission = (tool: string, account: string, fields: Inputs, input: Schema.JsonObject, intentId: string | undefined): Submission => ({ tool, form: formOf(fields), account, input, intentId, state: "first", at: Date.now() });

export const resubmitted = (held: Submission): Submission => ({ ...held, state: held.state === "refused" ? "first" : "open", at: Date.now() });

export const makeDrafts = () => {
  const drafts = new Map<string, Inputs>();

  const draftOf = (location: string, linked: Inputs): Inputs => drafts.get(location) ?? linked;

  const keepDraft = (location: string, inputs: Inputs) => {
    drafts.set(location, inputs);
  };

  const unresolved = new Map<string, Submission>();

  let earlier = loadSubmissions();

  let known: Known | null = null;

  const persist = () =>
    saveSubmissions([
      ...earlier,
      ...[...unresolved.values()].flatMap(({ tool, form, account, intentId, state, at, ...named }): ReadonlyArray<Stored> =>
        intentId === undefined || state === "arrived" || known?.listed.has(account) === false ? [] : [{ digest: digestOf(intentId, { tool, form }), account, intentId, ...attemptIn(named), state, at }],
      ),
    ]);

  persist();

  const confirmAccounts = (accounts: Known) => {
    known = accounts;
    earlier = earlier.filter(({ account }) => accounts.listed.has(account));
    persist();
  };

  const keepSubmission = (submission: Submission) => {
    const key = keyOf(submission);
    earlier = earlier.filter((stored) => !names(stored, submission));
    unresolved.delete(key);
    if (submission.intentId !== undefined) unresolved.set(key, submission);
    persist();
  };

  const heldSubmission = (tool: string, account: string, fields: Inputs, input: Schema.JsonObject): Submission | null => {
    const change = { tool, account, form: formOf(fields) };
    const held = unresolved.get(keyOf(change));
    if (held !== undefined) return held;
    const stored = earlier.findLast((stored) => names(stored, change));
    return stored === undefined ? null : { ...change, input, intentId: stored.intentId, ...attemptIn(stored), state: stored.state, at: stored.at };
  };

  const openAccount = (tool: string, fields: Inputs) => {
    const form = formOf(fields);
    const held = [...unresolved.values()].findLast((submission) => submission.tool === tool && submission.form === form && submission.state !== "refused");
    if (held !== undefined || known === null) return held?.account ?? null;
    const { connected } = known;
    return earlier.findLast((stored) => stored.state !== "refused" && connected.has(stored.account) && names(stored, { tool, form, account: stored.account }))?.account ?? null;
  };

  const failed = (submission: Submission, unclear: boolean) => {
    const key = keyOf(submission);
    if (unresolved.get(key) !== submission) return;
    unresolved.set(key, { ...submission, state: submission.state === "first" && !unclear ? "refused" : "open" });
    persist();
  };

  const naming = (submission: Submission, attempt: string): Submission => {
    const key = keyOf(submission);
    if (unresolved.get(key) !== submission) return submission;
    const next: Submission = { ...submission, attempt, state: "open" };
    unresolved.set(key, next);
    persist();
    return next;
  };

  const arrived = (submission: Submission) => {
    const key = keyOf(submission);
    if (unresolved.get(key) !== submission) return;
    unresolved.set(key, { ...submission, state: "arrived" });
    persist();
  };

  const answered = (submission: Submission) => {
    const key = keyOf(submission);
    if (unresolved.get(key) !== submission) return;
    unresolved.delete(key);
    persist();
  };

  return { draftOf, keepDraft, confirmAccounts, keepSubmission, heldSubmission, openAccount, failed, naming, arrived, answered };
};

export const { draftOf, keepDraft, confirmAccounts, keepSubmission, heldSubmission, openAccount, failed, naming, arrived, answered } = makeDrafts();
