import { CatalogError } from "@ownmcp.dev/contracts/errors";
import { AccountList, Grant, GrantAccess, IntegrationAction, type GrantSave, type Level, type Principal } from "@ownmcp.dev/contracts/grant";
import { Effect, Result, Schema } from "effect";
import { nextTurn, type Turn } from "$lib/turn.ts";
import type { Place } from "../catalog.ts";
import { readLimits } from "../limits.ts";
import { inTurnResult, rereading } from "../pages/reads.ts";
import { listAccounts, readAccess, readOffering, saveGrant } from "./contract.ts";
import { type Account, type Draft, dirty, levelOf, rebase, start, withoutGone } from "./draft.ts";

const Names = Schema.ReadonlySet(Schema.String);

export const DraftModel = Schema.Struct({
  saved: Grant,
  revision: Schema.String,
  grant: Grant,
  checked: Schema.Array(Schema.Struct({ kind: Schema.Literal("account"), account: Schema.String, integration: Schema.String })),
  choices: Schema.ReadonlyMap(Schema.String, Schema.ReadonlyMap(Schema.String, Schema.Struct({ on: Schema.Boolean, effect: IntegrationAction.fields.effect }))),
  cycles: Schema.ReadonlyMap(Schema.String, Schema.ReadonlyMap(Schema.String, Names)),
});

const Offered = Schema.Record(Schema.String, Schema.Struct({ label: Schema.String, logo: Schema.String, actions: Schema.Array(IntegrationAction) }));

export type Listed = AccountList["accounts"][number];

export const Snapshot = Schema.Struct({ access: GrantAccess, accounts: AccountList.fields.accounts, offered: Offered, refused: Schema.Record(Schema.String, CatalogError) });

export type Snapshot = typeof Snapshot.Type;

export const Changed = Schema.Array(Schema.Struct({ key: Schema.String, label: Schema.String }));

export type Changed = typeof Changed.Type;

export const changedLine = (changed: Changed) => `${changed.map(({ label }) => label).join(", ")} changed outside this page.`;

export const labelOf = (listed: ReadonlyArray<Listed>) => (key: string) => listed.find((held) => `${held.integration}/${held.selector}` === key)?.label ?? key.slice(key.indexOf("/") + 1);

export const accountsOf = (listed: ReadonlyArray<Listed>): ReadonlyArray<Account> => listed.map(({ selector, integration }) => ({ kind: "account", account: selector, integration }));

export const offeredOn = (accounts: ReadonlyArray<Listed>) =>
  Effect.map(
    Effect.forEach([...new Set(accounts.flatMap(({ integration, integrationInstalled }) => (integrationInstalled ? [integration] : [])))], (integration) => Effect.map(readOffering(integration), ({ label, logo, actions }) => [integration, { label, logo, actions }] as const)),
    (pairs) => Object.fromEntries(pairs),
  );

const refusedOn = (accounts: ReadonlyArray<Listed>) =>
  Effect.map(
    Effect.forEach(accounts.filter(({ integrationInstalled }) => !integrationInstalled), ({ integration, selector }) => Effect.map(Effect.result(readLimits(selector)), (read) => (Result.isFailure(read) ? [[integration, read.failure] as const] : []))),
    (refusals) => Object.fromEntries(refusals.flat()),
  );

const snapshotOf = (principal: Principal): Effect.Effect<Snapshot, CatalogError> =>
  Effect.flatMap(Effect.all({ access: readAccess(principal), accounts: listAccounts }), ({ access, accounts }) =>
    Effect.map(Effect.all({ offered: offeredOn(accounts), refused: refusedOn(accounts) }), (found) => ({ access, accounts, ...found })),
  );

const askedNow = (principal: Principal) =>
  Effect.suspend(() => {
    const asked = nextTurn();
    return Effect.map(snapshotOf(principal), (snapshot) => ({ snapshot, asked }));
  });

export const accessReads = (principal: Principal, place: Place) => rereading(askedNow(principal), place);

export const isCurrent = (asked: Turn, { saving, savedAt }: { readonly saving: boolean; readonly savedAt: Turn }) => !saving && asked > savedAt;

const hasEntry = (grant: Draft["grant"], account: Account) =>
  grant.entries.some((entry) => entry.kind === "account" && entry.account === account.account && entry.integration === account.integration);

const keepSaved = (draft: Draft, accounts: ReadonlyArray<Account>): Draft =>
  JSON.stringify(draft.grant.selection) === JSON.stringify(draft.saved.selection)
    ? draft
    : {
        ...draft,
        grant: accounts.reduce(
          (grant, account) =>
            hasEntry(grant, account)
              ? grant
              : { ...grant, entries: [...grant.entries, { kind: "account" as const, account: account.account, integration: account.integration, level: levelOf(draft.saved, account), exceptions: [] }] },
          draft.grant,
        ),
      };

const named = (changed: Changed, keys: ReadonlyArray<string>, listed: ReadonlyArray<Listed>): Changed => {
  const labels = listed.map(({ integration, selector, label }) => ({ key: `${integration}/${selector}`, label }));
  return [
    ...changed.map((before) => labels.find(({ key }) => key === before.key) ?? before),
    ...labels.filter(({ key }) => keys.includes(key) && !changed.some((before) => before.key === key)),
  ];
};

export const received = (previous: Draft | null, changed: Changed, snapshot: Snapshot): { readonly draft: Draft; readonly changed: Changed } => {
  const accounts = accountsOf(snapshot.accounts);
  const draft = previous === null ? null : withoutGone(previous, accounts);
  if (draft === null || !dirty(draft)) return { draft: start(snapshot.access.grant, snapshot.access.revision, accounts), changed: [] };
  if (draft.revision === snapshot.access.revision) return { draft: keepSaved(draft, accounts), changed: named(changed, [], snapshot.accounts) };
  const rebased = rebase(draft, snapshot.access, accounts);
  return { draft: rebased.draft, changed: named(changed, rebased.changed, snapshot.accounts) };
};

export const allowsEverything = (draft: Draft, listed: ReadonlyArray<Listed>, offered: Snapshot["offered"]) =>
  draft.saved.newTools === "level" && newAccountsLevel(draft.saved) === "readWrite" && accountRows({ ...draft, grant: draft.saved }, listed, offered).every(({ level, off }) => level === "readWrite" && off === 0);

export type Saving = { readonly at: Turn } & ({ readonly _tag: "Saved"; readonly access: GrantAccess } | { readonly _tag: "Refused"; readonly error: CatalogError; readonly snapshot: Snapshot | null });

export const save = (body: GrantSave): Effect.Effect<Saving> =>
  Effect.flatMap(Effect.result(saveGrant(body)), (result): Effect.Effect<Saving> =>
    Result.isSuccess(result)
      ? Effect.sync(() => ({ _tag: "Saved", access: result.success, at: nextTurn() }))
      : Effect.map(inTurnResult(askedNow(body.grant.principal)), (reread): Saving => ({ _tag: "Refused", error: result.failure, ...(Result.isSuccess(reread) ? { snapshot: reread.success.snapshot, at: reread.success.asked } : { snapshot: null, at: nextTurn() }) })),
  );

export const newAccountsLevel = (grant: Draft["grant"]): Level => (grant.selection.kind === "allAccounts" ? grant.selection.defaultLevel : "none");

export const accountRows = (draft: Draft, listed: ReadonlyArray<Listed>, offered: Snapshot["offered"]) =>
  listed.flatMap((held) => {
    const entry = draft.grant.entries.find((candidate) => candidate.kind === "account" && candidate.account === held.selector && candidate.integration === held.integration);
    if (entry === undefined && draft.grant.selection.kind !== "allAccounts") return [];
    const account: Account = { kind: "account", account: held.selector, integration: held.integration };
    const offering = offered[held.integration];
    return [{ key: `${held.integration}/${held.selector}`, selector: held.selector, slug: held.integration, label: held.label, integration: offering?.label ?? held.integration, logo: offering?.logo ?? null, state: held.state, level: levelOf(draft.grant, account), off: (entry?.exceptions ?? []).filter((name) => offering?.actions.some((action) => action.name === name) === true).length }];
  });
