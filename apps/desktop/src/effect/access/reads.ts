import type { CatalogError } from "@ownmcp/contracts/errors";
import { Grant, type Level } from "@ownmcp/contracts/grant";
import { Effect, Result, Schema, Stream } from "effect";
import { rereads } from "$lib/current.ts";
import { enginePhases } from "$lib/shell.ts";
import { inTurnResult } from "../pages/reads.ts";
import { Access, Listed, listAccounts, readAccess, type SavePayload, saveGrant } from "./contract.ts";
import { type Account, type Draft, levelOf, rebase, start } from "./draft.ts";

const Names = Schema.ReadonlySet(Schema.String);

export const DraftModel = Schema.Struct({
  saved: Grant,
  revision: Schema.String,
  grant: Grant,
  checked: Schema.Array(Schema.Struct({ kind: Schema.Literal("account"), account: Schema.String, integration: Schema.String })),
  accepted: Schema.ReadonlyMap(Schema.String, Names),
  cycles: Schema.ReadonlyMap(Schema.String, Schema.ReadonlyMap(Schema.String, Names)),
});

export const Snapshot = Schema.Struct({ access: Access, accounts: Schema.Array(Listed) });

export type Snapshot = typeof Snapshot.Type;

export const accountsOf = (listed: ReadonlyArray<Listed>): ReadonlyArray<Account> => listed.map(({ account, integration }) => ({ kind: "account", account, integration }));

const snapshotOf = (profile: string) => Effect.all({ access: readAccess(profile), accounts: listAccounts });

export const accessReads = (profile: string) => Stream.mapEffect(rereads(enginePhases), () => inTurnResult(snapshotOf(profile)));

const sameGrant = Schema.toEquivalence(Grant);

export const dirty = (draft: Draft) => !sameGrant(draft.grant, draft.saved) || [...draft.accepted.values()].some((names) => names.size > 0);

export const received = (draft: Draft | null, changed: ReadonlyArray<string>, snapshot: Snapshot): { readonly draft: Draft; readonly changed: ReadonlyArray<string> } => {
  const accounts = accountsOf(snapshot.accounts);
  if (draft === null || !dirty(draft)) return { draft: start(snapshot.access.grant, snapshot.access.revision, accounts), changed: [] };
  if (draft.revision === snapshot.access.revision) return { draft, changed };
  const rebased = rebase(draft, snapshot.access, accounts);
  return { draft: rebased.draft, changed: [...changed, ...rebased.changed.filter((name) => !changed.includes(name))] };
};

export type Saving = { readonly _tag: "Saved"; readonly access: Access } | { readonly _tag: "Conflicted"; readonly snapshot: Snapshot } | { readonly _tag: "Refused"; readonly error: CatalogError };

export const save = (profile: string, body: typeof SavePayload.Type): Effect.Effect<Saving> =>
  Effect.flatMap(inTurnResult(saveGrant(body)), (result): Effect.Effect<Saving> => {
    if (Result.isSuccess(result)) return Effect.succeed({ _tag: "Saved", access: result.success });
    if (result.failure._tag !== "SettingsConflict") return Effect.succeed({ _tag: "Refused", error: result.failure });
    return Effect.map(inTurnResult(snapshotOf(profile)), (reread): Saving => (Result.isSuccess(reread) ? { _tag: "Conflicted", snapshot: reread.success } : { _tag: "Refused", error: reread.failure }));
  });

export const newAccountsLevel = (grant: Draft["grant"]): Level => (grant.selection.kind === "allAccounts" ? grant.selection.defaultLevel : "none");

export const accountRows = (draft: Draft, listed: ReadonlyArray<Listed>) =>
  listed.flatMap((held) => {
    const entry = draft.grant.entries.find((candidate) => candidate.kind === "account" && candidate.account === held.account && candidate.integration === held.integration);
    if (entry === undefined && draft.grant.selection.kind !== "allAccounts") return [];
    const account: Account = { kind: "account", account: held.account, integration: held.integration };
    return [{ key: `${held.integration}/${held.account}`, label: held.label ?? held.account, integration: held.integration, level: levelOf(draft.grant, account), off: entry?.exceptions.length ?? 0 }];
  });
