import type { AccountConnectRequest } from "@ownmcp/contracts/connect";
import type { CatalogError } from "@ownmcp/contracts/errors";
import type { AccountChange, AccountState } from "@ownmcp/contracts/grant";
import type { Step } from "@ownmcp/core/account";
import { grantDenied } from "@ownmcp/core/grant";
import { Effect } from "effect";
import { AccountTurns } from "./account-turns.ts";
import { type Absent, Installed, stateOf } from "./accounts.ts";
import { visibleTo } from "./catalog-actions.ts";
import { Connects } from "./connect.ts";
import { Principal } from "./profiles.ts";
import { authorizedAmong, unknownAccount } from "./settings-actions.ts";

const refusedAt = (text: string): CatalogError => ({ _tag: "InputInvalid", details: [{ origin: "core", text }], paths: ["/account"] });

const answerOf = (account: string, step: Step | Absent): Effect.Effect<AccountChange, CatalogError> => {
  switch (step._tag) {
    case "Moved":
    case "Unchanged":
      return Effect.succeed({ account, state: stateOf(step.account) });
    case "Refused":
      return Effect.fail(refusedAt("This account is disconnected. Connect it first."));
    case "Absent":
    case "Stale":
      return Effect.fail(refusedAt("This version does not support this account."));
  }
};

const changed = (account: string, event: "pause" | "resume" | "disconnect") =>
  Effect.gen(function* () {
    const { known } = yield* Installed;
    yield* authorizedAmong(
      Effect.map(known, (rows) => rows.map(({ account, integration }) => ({ kind: "account" as const, account, integration }))),
      account,
    );
    return yield* answerOf(account, yield* (yield* AccountTurns)[event](account));
  });

export const pauseAccount = (account: string) => changed(account, "pause");

export const resumeAccount = (account: string) => changed(account, "resume");

export const disconnectAccount = (account: string) => changed(account, "disconnect");

export const connectAccount = (request: AccountConnectRequest) =>
  Effect.gen(function* () {
    if ((yield* Principal)._tag !== "Owner") return yield* Effect.fail(grantDenied);
    const connects = yield* Connects;
    if (request.form === "follow") return yield* connects.follow(request.attempt, request.state);
    if (request.attempt !== undefined) return yield* connects[request.form](request.attempt);
    return yield* connects.start(request.account === undefined ? { integration: request.integration, label: request.label } : { account: request.account });
  });

const blockedBy = { paused: "account_paused", signedOut: "signed_out", disconnected: "account_disconnected", unsupported: "account_unsupported" } as const satisfies { readonly [S in Exclude<AccountState, "active">]: string };

export const accountEffective = (account: string) =>
  Effect.gen(function* () {
    const { known } = yield* Installed;
    const held = (yield* visibleTo(yield* known)).find((row) => row.account === account);
    if (held === undefined) return yield* Effect.fail((yield* Principal)._tag === "Owner" ? unknownAccount(account, "/effectiveFor/account") : grantDenied);
    return held.state === "active" ? { state: "available" as const } : { state: "blocked" as const, source: blockedBy[held.state] };
  });
