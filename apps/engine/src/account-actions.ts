import type { ClientProfile } from "@ownmcp.dev/actions/registry";
import type { AccountConnectRequest } from "@ownmcp.dev/contracts/connect";
import type { CatalogError } from "@ownmcp.dev/contracts/errors";
import { type AccountDeletion, type AccountDeletionRequest, type AccountFiles, DataClass, type DataDeletion, type DataDeletionRequest, type FilesChoice, type FolderOpened } from "@ownmcp.dev/contracts/account-data";
import type { AccountChange, AccountState } from "@ownmcp.dev/contracts/grant";
import { isVisible, readsAsWritten } from "@ownmcp.dev/contracts/shown-text";
import type { Step } from "@ownmcp.dev/core/account";
import { grantDenied, managesAccount, resourceLevel } from "@ownmcp.dev/core/grant";
import { Effect, Option, Result, Stream } from "effect";
import { AccountData } from "./account-data.ts";
import { AccountTurns, type Permitted } from "./account-turns.ts";
import { type Absent, Installed, type Known, stateOf, type Unsaved } from "./accounts.ts";
import { visibleTo } from "./catalog-actions.ts";
import { Connects, type Guest, type View } from "./connect.ts";
import { EventAuthority, named } from "./events/authority.ts";
import { type Assistant, Principal, Profiles, stdio, Stopping } from "./profiles.ts";
import { authorizedAmong, unknownAccount } from "./settings-actions.ts";
import { ShellControl } from "./supervised.ts";

const refusedAt = (text: string, path = "/account"): CatalogError => ({ _tag: "InputInvalid", details: [{ origin: "core", text }], paths: [path] });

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

const pausing = (account: string, permitted: Permitted) =>
  Effect.gen(function* () {
    const { known } = yield* Installed;
    const { pause } = yield* AccountTurns;
    return yield* Effect.catchIf(pause(account, permitted), isUnsaved, (error) =>
      Effect.flatMap(Effect.orElseSucceed(known, () => []), (rows) => Effect.fail<CatalogError>(rows.some((row) => row.account === account && notPaused.has(row.state)) ? { ...error, accountRuns: true } : error)),
    );
  });

const resuming = (account: string, permitted: Permitted) => Effect.flatMap(AccountTurns, ({ resume }) => resume(account, permitted));

const disconnecting = (account: string, permitted: Permitted) => Effect.flatMap(AccountTurns, ({ disconnect }) => disconnect(account, permitted));

const resourcesOf = (rows: ReadonlyArray<Known>) => rows.map(({ account, integration }) => ({ kind: "account" as const, account, integration }));

const managed = (account: string) => Effect.flatMap(Installed, ({ known }) => authorizedAmong(Effect.map(known, resourcesOf), account));

const stillManaged = (account: string) =>
  Effect.gen(function* () {
    yield* managed(account);
    return Effect.provideContext(Effect.asVoid(managed(account)), yield* Effect.context<Effect.Services<ReturnType<typeof managed>>>()) satisfies Permitted;
  });

const mayConnect = ({ desktopControl, disconnected }: ClientProfile) => desktopControl && disconnected !== true;

const guestOf = (profile: string) =>
  Effect.gen(function* () {
    const profiles = yield* Profiles;
    const { known } = yield* Installed;
    const view = Effect.gen(function* () {
      if (!Option.exists(yield* profiles.find(profile), mayConnect)) return undefined;
      const resources = resourcesOf(yield* known);
      const grant = yield* profiles.grant(stdio(profile));
      return {
        sees: (account) => resources.some((held) => held.account === account && resourceLevel(grant, held) !== "none"),
        manages: (account) => managesAccount(grant, resources, account),
      } satisfies View;
    });
    const withdrawn = Stream.runHead(Stream.filter(profiles.changes(profile), (current) => !mayConnect(current)));
    return { profile, view, leaves: Effect.raceFirst(yield* Stopping, Effect.asVoid(withdrawn)) } satisfies Guest;
  });

const guestFor = (caller: Assistant) => {
  switch (caller._tag) {
    case "Profile":
      return guestOf(caller.profile);
    case "Registration":
      return Effect.fail(grantDenied);
  }
};

const givingUp = <A, E, R>(account: string, change: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    return yield* (yield* Principal)._tag === "Owner" ? change : (yield* Connects).givingUp(account)(change);
  });

const changed = <R>(account: string, change: (account: string, permitted: Permitted) => Effect.Effect<Step | Absent, CatalogError, R>) =>
  Effect.flatMap(stillManaged(account), (permitted) => Effect.flatMap(change(account, permitted), (step) => answerOf(account, step)));

export const pauseAccount = (account: string) => changed(account, pausing);

export const resumeAccount = (account: string) => changed(account, resuming);

export const disconnectAccount = (account: string) => Effect.flatMap(stillManaged(account), (permitted) => givingUp(account, Effect.flatMap(disconnecting(account, permitted), (step) => answerOf(account, step))));

const shownLabel = (label: string): Effect.Effect<void, CatalogError> => {
  if (!readsAsWritten(label)) return Effect.fail(refusedAt("The label holds a control character, one that turns the writing direction or half of an emoji.", "/label"));
  return isVisible(label) ? Effect.void : Effect.fail(refusedAt("The label has no visible character.", "/label"));
};

export const labelAccount = (account: string, label: string) =>
  Effect.map(changed(account, (_, permitted) => Effect.andThen(shownLabel(label), Effect.flatMap(AccountData, ({ relabel }) => relabel(account, label, permitted)))), (change) => ({ ...change, label }));

export const connectAccount = (request: AccountConnectRequest) =>
  Effect.gen(function* () {
    const connects = yield* Connects;
    const principal = yield* Principal;
    const guest = principal._tag === "Owner" ? undefined : yield* guestFor(principal);
    if (request.form === "follow") return yield* (guest === undefined ? connects.follow(request.attempt, request.state, request.step) : connects.followFor(guest, request.attempt, request.state, request.step));
    if (request.attempt !== undefined) {
      if (guest !== undefined) return yield* Effect.fail(grantDenied);
      return yield* (request.form === "present" ? connects.present(request.attempt, request.step) : connects.cancel(request.attempt));
    }
    if (request.label !== undefined) yield* shownLabel(request.label);
    const target = request.account === undefined ? { integration: request.integration, label: request.label } : { account: request.account };
    return yield* (guest === undefined ? connects.start(target) : connects.startFor(guest, target));
  });

const ownerAlone = Effect.flatMap(Principal, ({ _tag }) => (_tag === "Owner" ? Effect.void : Effect.fail(grantDenied)));

const erasing = ({ account, classes }: DataDeletionRequest, choice?: FilesChoice) =>
  Effect.gen(function* () {
    const permitted = yield* stillManaged(account);
    const answer = yield* (yield* AccountData).erase(account, classes, permitted, choice);
    switch (answer._tag) {
      case "Refused":
        return yield* Effect.fail(answer.reason === "connected" ? refusedAt("This account is connected. Disconnect it before you delete its data.") : unknownAccount(account));
      case "Absent":
        return yield* Effect.fail(refusedAt("This version does not support this account."));
      case "Kept":
        return yield* Effect.fail(refusedAt("The files of this account stay on this device. Nothing was changed.", "/files"));
      case "Done":
        return named({ account, state: answer.state, classes: answer.classes }, (yield* EventAuthority).holding(account)) satisfies DataDeletion;
    }
  });

export const deleteAccountData = (request: DataDeletionRequest) => Effect.andThen(ownerAlone, erasing(request));

const everRegistered = (account: string) => Effect.flatMap(Installed, ({ ever }) => Effect.map(ever, (rows) => rows.find((row) => row.account === account)));

const withFiles = (deleted: DataDeletion) =>
  Effect.gen(function* () {
    const { others, deletion } = yield* (yield* AccountData).filesOf(deleted.account);
    const isErased = deleted.state === "erased";
    return { ...deleted, files: isErased ? null : deletion, kept: isErased && others === "some" } satisfies AccountDeletion;
  });

export const erasedBefore = (account: string) =>
  Effect.gen(function* () {
    if ((yield* Principal)._tag !== "Owner") return undefined;
    const row = yield* Effect.orElseSucceed(everRegistered(account), () => undefined);
    return row?.state === "erased" ? yield* withFiles({ account, state: "erased", classes: [] }) : undefined;
  });

export const deleteAccount = ({ account, files }: AccountDeletionRequest) =>
  Effect.gen(function* () {
    yield* ownerAlone;
    const deletion = yield* Effect.result(erasing({ account, classes: DataClass.literals }, files));
    if (Result.isSuccess(deletion)) return yield* withFiles(deletion.success);
    return (yield* erasedBefore(account)) ?? (yield* Effect.fail(deletion.failure));
  });

export const showAccountFiles = (account: string) =>
  Effect.gen(function* () {
    yield* ownerAlone;
    yield* managed(account);
    const { folder, files, bytes, others, choice, deletion } = yield* (yield* AccountData).filesOf(account);
    return { account, folder, files, bytes, others, choice, deletion } satisfies AccountFiles;
  });

export const openAccountFolder = (account: string) =>
  Effect.gen(function* () {
    yield* ownerAlone;
    if ((yield* everRegistered(account)) === undefined) return yield* Effect.fail(unknownAccount(account));
    const { folder, state } = yield* (yield* AccountData).filesOf(account);
    switch (state) {
      case "gone":
        return { result: "unreachable" } satisfies FolderOpened;
      case "refused":
        return yield* Effect.fail(refusedAt("Something else is in the place of the folder of this account. Nothing was opened."));
      case "there":
        return yield* (yield* ShellControl).openFolder(folder);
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
