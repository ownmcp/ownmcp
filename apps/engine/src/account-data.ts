import type { DataClass, DataDeletion, FilesChoice } from "@ownmcp.dev/contracts/account-data";
import type { CatalogError } from "@ownmcp.dev/contracts/errors";
import type { OwnerSummary } from "@ownmcp.dev/mirror/capture";
import type { ClassHeld } from "@ownmcp.dev/mirror/erase";
import type { CaptureOwner } from "@ownmcp.dev/mirror/fence";
import type { Account, Step } from "@ownmcp.dev/core/account";
import { Context, Duration, Effect, Layer, PubSub, Stream } from "effect";
import type { ShownFiles } from "./account-erasers.ts";
import type { Permitted } from "./account-turns.ts";
import { type Absent, AccountRegistry } from "./accounts.ts";
import { Connects } from "./connect.ts";
import { EventAuthority } from "./events/authority.ts";
import { DeviceStores, FenceStore } from "./platform.ts";
import { isConnected, isDisconnected } from "./publication-rule.ts";
import { SavedAccounts } from "./saved-accounts.ts";

type Answer = ({ readonly _tag: "Done" } & Omit<DataDeletion, "account">) | Extract<Step, { readonly _tag: "Refused" }> | { readonly _tag: "Absent" | "Kept" };

export type AccountData = {
  readonly erase: (account: string, classes: ReadonlyArray<DataClass>, permitted?: Permitted, choice?: FilesChoice) => Effect.Effect<Answer, CatalogError>;
  readonly relabel: (account: string, label: string, permitted?: Permitted) => Effect.Effect<Step | Absent, CatalogError>;
  readonly relabelled: Stream.Stream<void>;
  readonly filesOf: (account: string) => Effect.Effect<ShownFiles, CatalogError>;
  readonly captureOwners: Effect.Effect<ReadonlyArray<OwnerSummary>, CatalogError>;
  readonly eraseCaptures: (owner: CaptureOwner) => Effect.Effect<ClassHeld["cause"] | undefined, CatalogError>;
};

export const AccountData = Context.Reference<AccountData>("ownmcp/engine/AccountData", { defaultValue: () => ({ erase: () => Effect.fail({ _tag: "StoreRefused" }), relabel: () => Effect.fail({ _tag: "StoreRefused" }), relabelled: Stream.empty, filesOf: () => Effect.fail({ _tag: "StoreRefused" }), captureOwners: Effect.fail({ _tag: "StoreRefused" }), eraseCaptures: () => Effect.fail({ _tag: "StoreRefused" }) }) });

export const HeldRetry = Context.Reference<Duration.Duration>("ownmcp/engine/HeldRetry", { defaultValue: () => Duration.seconds(30) });

export const layerAccountData = Layer.effect(AccountData)(
  Effect.gen(function* () {
    const registry = yield* AccountRegistry;
    const saved = yield* SavedAccounts;
    const stores = yield* DeviceStores;
    const fence = yield* FenceStore;
    const connects = yield* Connects;
    const every = yield* HeldRetry;
    const { leftover: held } = stores;
    const authority = yield* EventAuthority;
    const labels = yield* PubSub.sliding<void>(1);
    const pending = fence.use((register) => register.pending);
    const unfinished = Effect.map(Effect.all([fence.use((register) => register.erasures), pending, registry.known]), ([asked, open, rows]) =>
      asked.filter((account) => open.some((row) => row.account === account) || rows.some((row) => row.account === account && isDisconnected(row))),
    );
    const finishing = (account: string) => Effect.flatMap(connects.repairs(account), (repairs) => (repairs ? Effect.succeed(false) : stores.finish(account)));
    const finished = (account: string) => Effect.catchCause(saved.inSettledTurn(account, Effect.uninterruptible(finishing(account))), () => Effect.succeed(false));
    const isLeft = (account: string) => Effect.map(registry.known, (rows) => rows.some((row) => row.account === account && isDisconnected(row)));
    const ending = (account: string) => Effect.flatMap(isLeft(account), (isHere) => (isHere ? stores.endSession(account) : Effect.void));
    const ended = (account: string) => Effect.exit(saved.inSettledTurn(account, Effect.uninterruptible(ending(account))));
    const retried = Effect.gen(function* () {
      yield* held.close;
      const captures = yield* stores.finishCaptures;
      const ends = yield* Effect.forEach(yield* unfinished, finished);
      yield* Effect.forEach(yield* stores.sessionsLeft, ended);
      if (!captures || ends.includes(false) || (yield* pending).length > 0 || (yield* stores.sessionsLeft).length > 0) yield* held.open;
    }).pipe(Effect.onError(() => held.open));
    const round = Effect.andThen(Effect.andThen(Effect.raceFirst(held.await, stores.unfinishedCaptures), Effect.sleep(every)), Effect.exit(retried));
    const opening = Effect.raceFirst(fence.opened, Effect.forever(Effect.andThen(Effect.sleep(every), Effect.exit(stores.resume))));
    yield* Effect.forkScoped(Effect.andThen(Effect.andThen(opening, held.open), Effect.forever(round)));
    const isKept = (account: string) => Effect.map(registry.known, (rows) => rows.some((row) => row.account === account && isConnected(row)));
    const isStaying = (account: string) => Effect.map(stores.filesOf(account), ({ choice }) => choice === "keep");
    const erased = (account: string, classes: ReadonlyArray<DataClass>, permitted: Permitted, choice: FilesChoice | undefined) =>
      saved.inSettledTurn(
        account,
        Effect.uninterruptible(
          Effect.gen(function* () {
            yield* permitted;
            if (!(yield* isKept(account)) && (yield* connects.repairs(account))) return undefined;
            yield* stores.openRegister;
            if (choice === "delete" && (yield* isStaying(account))) return { _tag: "Kept" } as const;
            const step = yield* registry.apply(account, { _tag: "Delete" });
            if (step._tag === "Refused") return step;
            if (step._tag !== "Moved" && step._tag !== "Unchanged") return { _tag: "Absent" } as const;
            return { _tag: "Done", ...(yield* Effect.ensuring(stores.erase(account, classes, choice), held.open)) } as const;
          }),
        ),
      );
    const eraseCaptures = (owner: CaptureOwner) => {
      const erasing = Effect.ensuring(stores.eraseCaptures(owner), held.open);
      if (owner._tag === "Site") return Effect.uninterruptible(erasing);
      return saved.inSettledTurn(owner.account, Effect.uninterruptible(Effect.tap(erasing, (cause) => (cause === undefined ? Effect.exit(finishing(owner.account)) : Effect.void))));
    };
    const labelled = (account: string, kept: Account, label: string) =>
      Effect.flatMap(fence.use((register) => register.relabelled(account, label)), (written): Effect.Effect<Step, CatalogError> => (written ? Effect.as(PubSub.publish(labels, undefined), { _tag: "Unchanged", account: kept }) : Effect.fail({ _tag: "StoreRefused" })));
    const relabel = (account: string, label: string, permitted: Permitted = Effect.void) =>
      saved.inSettledTurn(
        account,
        Effect.uninterruptible(
          Effect.flatMap(Effect.andThen(permitted, registry.known), (rows): Effect.Effect<Step | Absent, CatalogError> => {
            const kept = rows.find((row) => row.account === account)?.held;
            if (kept === undefined) return Effect.succeed({ _tag: "Absent" });
            switch (kept._tag) {
              case "Deleting":
                return Effect.succeed({ _tag: "Refused", reason: "deleting" });
              case "Erased":
                return Effect.succeed({ _tag: "Refused", reason: "erased" });
              case "Active":
              case "Paused":
              case "Disconnected":
                return labelled(account, kept, label);
            }
          }),
        ),
      );
    return {
      relabel,
      relabelled: Stream.fromPubSub(labels),
      captureOwners: stores.captureOwners,
      eraseCaptures,
      filesOf: stores.filesOf,
      erase: (account, classes, permitted = Effect.void, choice) =>
        Effect.gen(function* () {
          for (;;) {
            if (!(yield* isKept(account))) yield* connects.ended(account);
            yield* authority.settled(account);
            const answer = yield* erased(account, classes, permitted, choice);
            if (answer !== undefined) return answer;
          }
        }),
    };
  }),
);
