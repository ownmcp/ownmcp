import { lstatSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { ProfileHeld } from "@ownmcp.dev/browser/errors";
import { processTable } from "@ownmcp.dev/browser/processes";
import { accountLayout, type ProcessTable } from "@ownmcp.dev/browser/profile";
import type { AccountFiles, ClassResult, FilesChoice, FilesHeld } from "@ownmcp.dev/contracts/account-data";
import type { Captures } from "@ownmcp.dev/mirror/capture";
import { type CredentialRef, Credentials, removedWith } from "@ownmcp.dev/mirror/credential";
import { type ClassEraser, ClassErasers, ClassHeld, type ClassOutcome, heldBy, makeEraser, mirrorClass } from "@ownmcp.dev/mirror/erase";
import type { Fence } from "@ownmcp.dev/mirror/fence";
import { StoreLocked } from "@ownmcp.dev/mirror/gate";
import type { Handles } from "@ownmcp.dev/mirror/lifetime";
import { nodeHost } from "@ownmcp.dev/mirror/storage";
import { setAsideIn } from "@ownmcp.dev/mirror/store";
import { Context, Effect, Option, Result } from "effect";
import type { AccountRegistry } from "./accounts.ts";
import { privateFolder } from "./bridge/private-folder.ts";
import { sessionEraser } from "./bridge/session-store.ts";
import { Bridges } from "./bridge/stops.ts";
import { removed } from "./browser-folder.ts";
import type { JournalServices } from "./daemon.ts";
import type { Files, FilesHeld as HeldInStore, Survey } from "./files/store.ts";
import { journalFile, mirrorLayout, settingsFile } from "./mirror-layout.ts";
import { isDisconnected } from "./publication-rule.ts";

export const browserClass = "browser";

export const captureClass = "capture";

export const fileClass = "file";

export const keptClass = "file-kept";

const sessionClass = "session";

const isThere = (folder: string) => lstatSync(folder, { throwIfNoEntry: false }) !== undefined;

const foldersOf = (fence: Pick<Fence, "identities" | "removals">, account: string) =>
  Effect.map(Effect.orDie(Effect.all([fence.identities, fence.removals])), (rows) => [...new Set(rows.flat().flatMap((row) => (row.account === account ? [row.folder] : [])))]);

const privateFolders = (installation: string, fence: Pick<Fence, "identities" | "removals">, account: string) =>
  Effect.flatMap(foldersOf(fence, account), (folders) => Effect.try({ try: () => folders.map((folder) => privateFolder(installation, folder)).filter(isThere), catch: heldBy }));

export const bridgeAccounts = (installation: string, { known }: Pick<AccountRegistry, "known">, ids: ReadonlySet<string>) => (fence: Pick<Fence, "identities" | "removals"> | undefined, account: string) =>
  Effect.gen(function* () {
    if (ids.size > 0 && (yield* known).some((row) => row.account === account && ids.has(row.integration))) return true;
    return fence !== undefined && (yield* privateFolders(installation, fence, account)).length > 0;
  });

export const EraserTable = Context.Reference<ProcessTable>("ownmcp/engine/EraserTable", { defaultValue: () => processTable() });

const heldFolder = (error: unknown) => (error instanceof ProfileHeld ? new ClassHeld({ cause: "inUse" }) : heldBy(error instanceof Error && error.cause !== undefined ? error.cause : error));

const browserEraser = (installation: string, fence: Fence, table: ProcessTable): ClassEraser => {
  const present = (account: string) =>
    Effect.gen(function* () {
      const layouts = (yield* foldersOf(fence, account)).map((folder) => accountLayout(installation, folder));
      return yield* Effect.try({ try: () => layouts.filter(({ root }) => isThere(root)), catch: heldBy });
    });
  const erased = (layout: ReturnType<typeof accountLayout>) =>
    Effect.andThen(Effect.mapError(removed(layout, table), heldFolder), process.platform === "win32" ? Effect.void : Effect.try({ try: () => nodeHost.syncDirectory(path.dirname(layout.root)), catch: heldBy }));
  return {
    name: browserClass,
    erase: ({ account }) =>
      Effect.flatMap(present(account), (layouts) =>
        Effect.flatMap(
          Effect.forEach(layouts, (layout) => Effect.result(erased(layout))),
          (results) => Effect.fromResult(Result.map(Result.all(results), ({ length }) => length)),
        ),
      ),
    present: ({ account }) => Effect.map(present(account), ({ length }) => length > 0),
  };
};

const bridgeEraser = (installation: string, fence: Fence, session: ReturnType<typeof sessionEraser>): Pick<ClassEraser, "erase" | "present"> => ({
  erase: (scope) =>
    Effect.gen(function* () {
      const count = yield* session.erase(scope);
      const folders = yield* privateFolders(installation, fence, scope.account);
      yield* Effect.forEach(folders, (folder) => Effect.tryPromise({ try: () => fs.rm(folder, { recursive: true, force: true, maxRetries: 10 }), catch: heldBy }));
      return count + folders.length;
    }),
  present: (scope) => Effect.flatMap(privateFolders(installation, fence, scope.account), ({ length }) => (length > 0 ? Effect.succeed(true) : session.present(scope))),
});

const signInEraser = (browser: ClassEraser, bridge: Pick<ClassEraser, "erase" | "present">, isOfBridge: (account: string) => Effect.Effect<boolean>): ClassEraser => ({
  name: browser.name,
  erase: (scope) =>
    Effect.gen(function* () {
      const results = [yield* Effect.result(browser.erase(scope)), ...((yield* isOfBridge(scope.account)) ? [yield* Effect.result(bridge.erase(scope))] : [])];
      return (yield* Effect.fromResult(Result.all(results))).reduce((sum, count) => sum + count, 0);
    }),
  present: (scope) => Effect.flatMap(browser.present(scope), (isPresent) => (isPresent ? Effect.succeed(true) : Effect.flatMap(isOfBridge(scope.account), (isBridge) => (isBridge ? bridge.present(scope) : Effect.succeed(false))))),
});

const captureEraser = (fence: Fence, captures: Captures): ClassEraser => {
  const ownerOf = (account: string) => ({ _tag: "Account", account }) as const;
  return {
    name: captureClass,
    erase: ({ account }) => Effect.mapError(captures.erase(ownerOf(account)), (error) => (error instanceof ClassHeld ? error : new ClassHeld({ cause: "fileError" }))),
    present: ({ account }) => Effect.map(Effect.orDie(fence.capturesOf(ownerOf(account))), ({ length }) => length > 0),
  };
};

export type FileStore = Pick<Files, "erase" | "abandon" | "survey" | "tidy">;

export type ShownFiles = Survey & Pick<AccountFiles, "choice" | "deletion">;

const holdsAny = ({ files, others }: Survey) => files > 0 || others !== "none";

const choiceIn = (requested: ReadonlyArray<string>): FilesChoice | null => {
  if (requested.includes(keptClass)) return "keep";
  return requested.includes(fileClass) ? "delete" : null;
};

const heldIn = ({ open, files, bytes }: HeldInStore, folder: string): FilesHeld => (open._tag === "Folder" ? { held: "folder", folder: open.folder, files, bytes } : { held: "file", name: open.first, folder, files, bytes });

export const accountFilesOver = (store: FileStore, fence: Pick<Fence, "requestsOf">) => {
  const waiting = new Map<string, FilesHeld>();
  const ended = (account: string) => Effect.sync(() => waiting.delete(account));
  const surveyed = (account: string) => Effect.orDie(store.survey(account));
  const choiceOf = (account: string) => Effect.map(fence.requestsOf(account), (requests) => choiceIn(requests.flat()));
  const deleting: ClassEraser = {
    name: fileClass,
    needsChoice: true,
    erase: ({ account }) =>
      store.erase(account).pipe(
        Effect.tap(() => ended(account)),
        Effect.tapError((error) => (error._tag === "FilesHeld" ? Effect.map(surveyed(account), ({ folder }) => waiting.set(account, heldIn(error, folder))) : Effect.void)),
        Effect.mapError(({ cause }) => new ClassHeld({ cause })),
      ),
    present: ({ account }) => Effect.flatMap(Effect.orDie(choiceOf(account)), (choice) => (choice === "keep" ? Effect.succeed(false) : Effect.map(surveyed(account), holdsAny))),
  };
  const keeping: ClassEraser = {
    name: keptClass,
    erase: ({ account }) =>
      store.abandon(account).pipe(
        Effect.tap(() => ended(account)),
        Effect.mapBoth({ onSuccess: ({ files }) => files, onFailure: () => new ClassHeld({ cause: "fileError" }) }),
      ),
    present: () => Effect.succeed(false),
  };
  return {
    classes: [deleting, keeping],
    choiceOf,
    survey: store.survey,
    tidy: store.tidy,
    shown: (account: string) => Effect.map(Effect.all([store.survey(account), choiceOf(account)]), ([surveyed, choice]): ShownFiles => ({ ...surveyed, choice, deletion: waiting.get(account) ?? null })),
  };
};

export type FilesOfAccounts = ReturnType<typeof accountFilesOver>;

const shownAs = (name: string) => (name === keptClass ? fileClass : name);

const resultOf = (outcome: ClassOutcome): ClassResult => (outcome._tag === "Erased" ? { name: shownAs(outcome.name), result: "erased" } : { name: shownAs(outcome.name), result: "held", cause: outcome.cause });

export const deletionsAt = (installation: string) =>
  Effect.gen(function* () {
    const { directoryOf, fileOf } = mirrorLayout(installation);
    const setAside = () => [...new Set([journalFile(installation), settingsFile(installation)].map((file) => path.dirname(file)))].flatMap(setAsideIn);
    const table = yield* EraserTable;
    const added = yield* ClassErasers;
    const { ids } = yield* Bridges;
    return (handles: Handles, fence: Fence, services: Context.Context<JournalServices>, registry: Pick<AccountRegistry, "apply" | "known">, captures: Captures, files: FilesOfAccounts) => {
      const credentials = Context.get(services, Credentials);
      const ofBridge = (account: string) => bridgeAccounts(installation, registry, ids)(fence, account);
      const isOfBridge = (account: string) => Effect.orElseSucceed(ofBridge(account), () => true);
      const session = sessionEraser({ directoryOf, fileOf }, fence, services);
      const signIns = signInEraser(browserEraser(installation, fence, table), bridgeEraser(installation, fence, session), isOfBridge);
      const sessions: ClassEraser = { name: sessionClass, erase: session.erase, present: () => Effect.succeed(false) };
      const removeCredential = (ref: CredentialRef) =>
        Effect.flatMap(credentials.keyring, (keyring) => (keyring._tag === "Ready" ? removedWith(credentials)(ref) : Effect.fail(new StoreLocked({ cause: keyring.cause }))));
      const besides = (account: string) =>
        Effect.match(registry.known, { onFailure: () => () => [], onSuccess: (rows) => (rows.every((row) => row.account === account || row.held?._tag === "Erased") ? setAside : () => []) });
      const eraserOver = (pending: Fence["pending"]) =>
        makeEraser({ handles, fence: { ...fence, pending }, storeOf: fileOf, directoryOf, removeCredential, besides, classes: [signIns, captureEraser(fence, captures), ...files.classes, sessions, ...added] });
      const pendingOf = (account: string) => Effect.map(fence.pending, (rows) => rows.filter((row) => row.account === account));
      const { erase, left, names: known } = eraserOver(fence.pending);
      const names = known.filter((name) => name !== sessionClass);
      const everyClass = (requested: ReadonlyArray<string>) => names.filter((name) => name !== keptClass || !requested.includes(fileClass));
      const placedIn = (account: string, outcome: ClassOutcome) => {
        if (outcome._tag === "Held" || shownAs(outcome.name) !== fileClass) return Effect.succeed(resultOf(outcome));
        return Effect.map(files.survey(account), ({ folder, others }): ClassResult => {
          const place = outcome.name === keptClass ? others === "some" && { folder } : outcome.removed > 0 && { emptied: folder };
          return { name: fileClass, result: "erased", ...place };
        });
      };
      const erasedFor = (account: string, classes: ReadonlyArray<string>) =>
        Effect.gen(function* () {
          const overruled = classes.includes(keptClass) ? [fileClass] : [];
          const asked = [...classes, ...(yield* pendingOf(account)).flatMap(({ selection }) => selection)].filter((name) => !overruled.includes(name));
          const takesAll = (yield* left(account)).every((name) => asked.includes(name) || overruled.includes(name));
          const outcomes = yield* erase(account, takesAll ? [...new Set([...classes, ...everyClass(asked)])] : classes, overruled);
          const wanted = classes.map(shownAs);
          const results = yield* Effect.forEach(outcomes, (outcome) => placedIn(account, outcome));
          return results.filter((entry) => entry.name !== sessionClass && (wanted.includes(entry.name) || entry.result === "held" || (entry.result === "erased" && entry.emptied !== undefined)));
        });
      const retainedOf = (account: string, name: string) =>
        name === fileClass ? Effect.map(files.survey(account), ({ folder, files: count, others }): ClassResult => ({ name, result: "retained", folder, files: count, others })) : Effect.succeed<ClassResult>({ name, result: "retained" });
      const isEnding = (account: string) => Effect.map(fence.requestsOf(account), (requests) => requests.some((requested) => [browserClass, mirrorClass].every((name) => requested.includes(name))));

      const closed = (account: string) =>
        Effect.gen(function* () {
          const open = (yield* pendingOf(account)).flatMap(({ selection }) => selection);
          const retained = (yield* left(account)).filter((name) => !open.includes(name));
          if (retained.length > 0) return { state: "disconnected" as const, classes: yield* Effect.forEach(retained, (name) => retainedOf(account, name)), stored: true };
          const lastKey = open.length > 0 ? Option.some<ReadonlyArray<ClassOutcome>>([]) : yield* Effect.option(erase(account, everyClass((yield* fence.requestsOf(account)).flat())));
          const classes = Option.getOrElse(lastKey, () => []).map(resultOf).filter(({ result }) => result === "held");
          const state = open.length > 0 || classes.length > 0 ? ("deleting" as const) : ("erased" as const);
          const stored = Option.isSome(lastKey) && (yield* Effect.isSuccess(Effect.andThen(fence.forgotten(account), registry.apply(account, { _tag: state === "deleting" ? "Forget" : "Erase" }))));
          if (stored && state === "erased") yield* files.tidy(account);
          return { state: stored ? state : ("deleting" as const), classes, stored };
        });

      const endSession = (account: string) =>
        Effect.gen(function* () {
          const outcomes = yield* erase(account, [sessionClass]);
          if (!outcomes.some(({ name, _tag }) => name === sessionClass && _tag === "Held")) return;
          const keyring = yield* credentials.keyring;
          return yield* keyring._tag === "Ready" ? new ClassHeld({ cause: "fileError" }) : new StoreLocked({ cause: keyring.cause });
        });

      const sessionsLeft = Effect.flatMap(registry.known, (rows) =>
        Effect.map(
          Effect.forEach(rows.filter(isDisconnected), ({ account }) => Effect.map(Effect.orElseSucceed(Effect.flatMap(ofBridge(account), (isBridge) => (isBridge ? session.present({ account }) : Effect.succeed(false))), () => true), (isLeft) => (isLeft ? [account] : []))),
          (accounts) => accounts.flat(),
        ),
      );

      return {
        endSession,
        sessionsLeft,
        endSessions: Effect.flatMap(sessionsLeft, Effect.forEach((account) => Effect.exit(endSession(account)))),
        erase: (account: string, named: ReadonlyArray<string>, choice?: FilesChoice) => {
          const classes = [...named, ...(choice === undefined ? [] : [choice === "keep" ? keptClass : fileClass])];
          return Effect.matchEffect(erasedFor(account, classes), {
            onSuccess: (results) => Effect.map(closed(account), (end) => ({ state: end.state, classes: [...results.filter(({ name }) => !end.classes.some((later) => later.name === name)), ...end.classes] })),
            onFailure: (error) =>
              error.reason === "Disconnected" ? Effect.succeed({ state: "disconnected" as const, classes: classes.map((name): ClassResult => ({ name: shownAs(name), result: "held", cause: "rotationOpen" })) }) : Effect.fail(error),
          });
        },
        finish: (account: string) =>
          Effect.gen(function* () {
            yield* eraserOver(pendingOf(account)).recovered;
            const row = (yield* registry.known).find((held) => held.account === account && isDisconnected(held));
            if (row === undefined || (row.held?._tag === "Disconnected" && !(yield* isEnding(account)))) return true;
            return (yield* closed(account)).stored;
          }),
      };
    };
  });

export type Deletions = ReturnType<Effect.Success<ReturnType<typeof deletionsAt>>>;
