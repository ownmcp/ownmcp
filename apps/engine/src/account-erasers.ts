import { lstatSync } from "node:fs";
import path from "node:path";
import { ProfileHeld } from "@ownmcp/browser/errors";
import { processTable } from "@ownmcp/browser/processes";
import { accountLayout, type ProcessTable } from "@ownmcp/browser/profile";
import type { ClassResult } from "@ownmcp/contracts/account-data";
import { type CredentialRef, type Credentials, removedWith } from "@ownmcp/mirror/credential";
import { type ClassEraser, ClassErasers, ClassHeld, type ClassOutcome, heldBy, makeEraser, mirrorClass } from "@ownmcp/mirror/erase";
import type { Fence } from "@ownmcp/mirror/fence";
import { StoreLocked } from "@ownmcp/mirror/gate";
import type { Handles } from "@ownmcp/mirror/lifetime";
import { nodeHost } from "@ownmcp/mirror/storage";
import { Context, Effect, Result } from "effect";
import type { AccountRegistry } from "./accounts.ts";
import { removed } from "./browser-folder.ts";
import { mirrorLayout } from "./mirror-layout.ts";
import { isDisconnected } from "./publication-rule.ts";

export const browserClass = "browser";

export const EraserTable = Context.Reference<ProcessTable>("ownmcp/engine/EraserTable", { defaultValue: () => processTable() });

const heldFolder = (error: unknown) => (error instanceof ProfileHeld ? new ClassHeld({ cause: "inUse" }) : heldBy(error instanceof Error && error.cause !== undefined ? error.cause : error));

const browserEraser = (installation: string, fence: Fence, table: ProcessTable): ClassEraser => {
  const present = (account: string) =>
    Effect.gen(function* () {
      const rows = [...(yield* Effect.orDie(fence.identities)), ...(yield* Effect.orDie(fence.removals))];
      const folders = new Set(rows.flatMap((row) => (row.account === account ? [row.folder] : [])));
      const layouts = [...folders].map((folder) => accountLayout(installation, folder));
      return yield* Effect.try({ try: () => layouts.filter(({ root }) => lstatSync(root, { throwIfNoEntry: false }) !== undefined), catch: heldBy });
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

const resultOf = (outcome: ClassOutcome): ClassResult => (outcome._tag === "Erased" ? { name: outcome.name, result: "erased" } : { name: outcome.name, result: "held", cause: outcome.cause });

export const deletionsAt = (installation: string) =>
  Effect.gen(function* () {
    const { directoryOf, fileOf } = mirrorLayout(installation);
    const table = yield* EraserTable;
    const added = yield* ClassErasers;
    return (handles: Handles, fence: Fence, credentials: Credentials["Service"], registry: Pick<AccountRegistry, "apply" | "known">) => {
      const removeCredential = (ref: CredentialRef) =>
        Effect.flatMap(credentials.keyring, (keyring) => (keyring._tag === "Ready" ? removedWith(credentials)(ref) : Effect.fail(new StoreLocked({ cause: keyring.cause }))));
      const eraserOver = (pending: Fence["pending"]) =>
        makeEraser({ handles, fence: { ...fence, pending }, storeOf: fileOf, directoryOf, removeCredential, classes: [browserEraser(installation, fence, table), ...added] });
      const pendingOf = (account: string) => Effect.map(fence.pending, (rows) => rows.filter((row) => row.account === account));
      const { erase, left } = eraserOver(fence.pending);

      const closed = (account: string) =>
        Effect.gen(function* () {
          const open = (yield* pendingOf(account)).flatMap(({ selection }) => selection);
          const retained = (yield* left(account)).filter((name) => !open.includes(name));
          if (retained.length > 0) return { state: "disconnected" as const, classes: retained.map((name): ClassResult => ({ name, result: "retained" })) };
          const lastKey = open.length > 0 ? [] : (yield* erase(account, [mirrorClass])).map(resultOf);
          const classes = lastKey.filter(({ result }) => result === "held");
          const state = open.length > 0 || classes.length > 0 ? ("deleting" as const) : ("erased" as const);
          yield* fence.forgotten(account);
          yield* registry.apply(account, { _tag: state === "deleting" ? "Forget" : "Erase" });
          return { state, classes };
        });

      return {
        erase: (account: string, classes: ReadonlyArray<string>) =>
          Effect.matchEffect(erase(account, classes), {
            onSuccess: (outcomes) =>
              Effect.map(closed(account), (end) => ({ state: end.state, classes: [...outcomes.map(resultOf).filter(({ name }) => !end.classes.some((later) => later.name === name)), ...end.classes] })),
            onFailure: (error) =>
              error.reason === "Disconnected" ? Effect.succeed({ state: "disconnected" as const, classes: classes.map((name): ClassResult => ({ name, result: "held", cause: "rotationOpen" })) }) : Effect.fail(error),
          }),
        finish: (account: string) =>
          Effect.gen(function* () {
            yield* eraserOver(pendingOf(account)).recovered;
            if ((yield* registry.known).some((row) => row.account === account && isDisconnected(row))) yield* closed(account);
          }),
      };
    };
  });

export type Deletions = ReturnType<Effect.Success<ReturnType<typeof deletionsAt>>>;
