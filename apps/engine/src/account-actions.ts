import type { AccountConnectRequest } from "@ownmcp/contracts/connect";
import type { CatalogError } from "@ownmcp/contracts/errors";
import type { DataDeletion, DataDeletionRequest } from "@ownmcp/contracts/account-data";
import type { AccountChange, AccountState } from "@ownmcp/contracts/grant";
import type { Step } from "@ownmcp/core/account";
import { grantDenied } from "@ownmcp/core/grant";
import { Effect, Option } from "effect";
import { AccountData } from "./account-data.ts";
import { AccountTurns } from "./account-turns.ts";
import { type Absent, Installed, stateOf, type Unsaved } from "./accounts.ts";
import { visibleTo } from "./catalog-actions.ts";
import { Connects } from "./connect.ts";
import { Principal } from "./profiles.ts";
import { authorizedAmong, unknownAccount } from "./settings-actions.ts";

const refusedAt = (text: string): CatalogError => ({ _tag: "InputInvalid", details: [{ origin: "core", text }], paths: ["/account"] });

const answerOf = (account: string, step: Step | Absent): Effect.Effect<AccountChange, CatalogError> => {
  switch (step._tag) {
    case "Moved":
    case "Unchanged": {
      const state = stateOf(step.account);
      return state === "erased" ? Effect.fail(unknownAccount(account)) : Effect.succeed({ account, state });
    }
    case "Refused":
      return Effect.fail(step.reason === "erased" ? unknownAccount(account) : refusedAt(step.reason === "deleting" ? "This account is being deleted. A new sign-in adds a new account." : "This account is disconnected. Connect it first."));
    case "Absent":
    case "Stale":
      return Effect.fail(refusedAt("This version does not support this account."));
  }
};

const notPaused: ReadonlySet<AccountState> = new Set(["active", "signedOut"]);

const isUnsaved = (error: CatalogError): error is Unsaved | Extract<CatalogError, { readonly _tag: "StoreRefused" }> => error._tag === "StorageFull" || error._tag === "NotSaved" || error._tag === "StoreRefused";

const pausing = (account: string) =>
  Effect.gen(function* () {
    const { known } = yield* Installed;
    const { pause } = yield* AccountTurns;
    return yield* Effect.catchIf(pause(account), isUnsaved, (error) =>
      Effect.flatMap(Effect.orElseSucceed(known, () => []), (rows) => Effect.fail<CatalogError>(rows.some((row) => row.account === account && notPaused.has(row.state)) ? { ...error, accountRuns: true } : error)),
    );
  });

const resuming = (account: string) => Effect.flatMap(AccountTurns, ({ resume }) => resume(account));

const disconnecting = (account: string) => Effect.flatMap(AccountTurns, ({ disconnect }) => disconnect(account));

const managed = (account: string) =>
  Effect.flatMap(Installed, ({ known }) =>
    authorizedAmong(
      Effect.map(known, (rows) => rows.map(({ account, integration }) => ({ kind: "account" as const, account, integration }))),
      account,
    ),
  );

const changed = <R>(account: string, change: Effect.Effect<Step | Absent, CatalogError, R>) =>
  Effect.gen(function* () {
    yield* managed(account);
    return yield* answerOf(account, yield* change);
  });

export const pauseAccount = (account: string) => changed(account, pausing(account));

export const resumeAccount = (account: string) => changed(account, resuming(account));

export const disconnectAccount = (account: string) => changed(account, disconnecting(account));

export const connectAccount = (request: AccountConnectRequest) =>
  Effect.gen(function* () {
    if ((yield* Principal)._tag !== "Owner") return yield* Effect.fail(grantDenied);
    const connects = yield* Connects;
    if (request.form === "follow") return yield* connects.follow(request.attempt, request.state);
    if (request.attempt !== undefined) return yield* connects[request.form](request.attempt);
    return yield* connects.start(request.account === undefined ? { integration: request.integration, label: request.label } : { account: request.account });
  });

export const deleteAccountData = ({ account, classes }: DataDeletionRequest) =>
  Effect.gen(function* () {
    if ((yield* Principal)._tag !== "Owner") return yield* Effect.fail(grantDenied);
    yield* managed(account);
    const permitted = Effect.provideContext(Effect.asVoid(managed(account)), yield* Effect.context<Effect.Services<ReturnType<typeof managed>>>());
    const answer = yield* (yield* AccountData).erase(account, classes, permitted);
    switch (answer._tag) {
      case "Refused":
        return yield* Effect.fail(answer.reason === "connected" ? refusedAt("This account is connected. Disconnect it before you delete its data.") : unknownAccount(account));
      case "Absent":
        return yield* Effect.fail(refusedAt("This version does not support this account."));
      case "Done":
        return { account, state: answer.state, classes: answer.classes } satisfies DataDeletion;
    }
  });

const blockedBy = { paused: "account_paused", checkpoint: "account_checkpoint", signedOut: "signed_out", disconnected: "account_disconnected", deleting: "account_deleting", unsupported: "account_unsupported" } as const satisfies { readonly [S in Exclude<AccountState, "active">]: string };

export const accountEffective = (account: string) =>
  Effect.gen(function* () {
    const { known, integrationOf } = yield* Installed;
    const held = (yield* visibleTo(yield* known)).find((row) => row.account === account);
    if (held === undefined) return yield* Effect.fail((yield* Principal)._tag === "Owner" ? unknownAccount(account, "/effectiveFor/account") : grantDenied);
    if (held.state !== "active") return { state: "blocked" as const, source: blockedBy[held.state] };
    return Option.isSome(integrationOf(held.integration)) ? { state: "available" as const } : { state: "blocked" as const, source: "integration_not_installed" as const };
  });
