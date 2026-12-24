import type { DataClass, DataDeletion } from "@ownmcp/contracts/account-data";
import type { CatalogError } from "@ownmcp/contracts/errors";
import type { Step } from "@ownmcp/core/account";
import { Context, Duration, Effect, Latch, Layer } from "effect";
import { AccountRegistry } from "./accounts.ts";
import { Connects } from "./connect.ts";
import { DeviceStores, FenceStore } from "./platform.ts";
import { isConnected } from "./publication-rule.ts";
import { SavedAccounts } from "./saved-accounts.ts";

type Answer = ({ readonly _tag: "Done" } & Omit<DataDeletion, "account">) | Extract<Step, { readonly _tag: "Refused" }> | { readonly _tag: "Absent" };

export type AccountData = { readonly erase: (account: string, classes: ReadonlyArray<DataClass>, permitted?: Effect.Effect<void, CatalogError>) => Effect.Effect<Answer, CatalogError> };

export const AccountData = Context.Reference<AccountData>("ownmcp/engine/AccountData", { defaultValue: () => ({ erase: () => Effect.fail({ _tag: "StoreRefused" }) }) });

export const HeldRetry = Context.Reference<Duration.Duration>("ownmcp/engine/HeldRetry", { defaultValue: () => Duration.seconds(30) });

export const layerAccountData = Layer.effect(AccountData)(
  Effect.gen(function* () {
    const registry = yield* AccountRegistry;
    const saved = yield* SavedAccounts;
    const stores = yield* DeviceStores;
    const fence = yield* FenceStore;
    const connects = yield* Connects;
    const every = yield* HeldRetry;
    const held = yield* Latch.make(false);
    const pending = fence.use((register) => register.pending);
    const retried = Effect.gen(function* () {
      yield* held.close;
      for (const account of new Set((yield* pending).map((row) => row.account))) yield* Effect.exit(saved.inSettledTurn(account, Effect.uninterruptible(stores.finish(account))));
      if ((yield* pending).length > 0) yield* held.open;
    }).pipe(Effect.onError(() => held.open));
    const round = Effect.andThen(Effect.andThen(held.await, Effect.sleep(every)), Effect.exit(retried));
    yield* Effect.forkScoped(Effect.andThen(Effect.andThen(fence.opened, held.open), Effect.forever(round)));
    const isKept = (account: string) => Effect.map(registry.known, (rows) => rows.some((row) => row.account === account && isConnected(row)));
    const erased = (account: string, classes: ReadonlyArray<DataClass>, permitted: Effect.Effect<void, CatalogError>) =>
      saved.inSettledTurn(
        account,
        Effect.uninterruptible(
          Effect.gen(function* () {
            yield* permitted;
            if (!(yield* isKept(account)) && (yield* connects.repairs(account))) return undefined;
            yield* stores.ensure;
            const step = yield* registry.apply(account, { _tag: "Delete" });
            if (step._tag === "Refused") return step;
            if (step._tag !== "Moved" && step._tag !== "Unchanged") return { _tag: "Absent" } as const;
            return { _tag: "Done", ...(yield* Effect.ensuring(stores.erase(account, classes), held.open)) } as const;
          }),
        ),
      );
    return {
      erase: (account, classes, permitted = Effect.void) =>
        Effect.gen(function* () {
          for (;;) {
            if (!(yield* isKept(account))) yield* connects.ended(account);
            const answer = yield* erased(account, classes, permitted);
            if (answer !== undefined) return answer;
          }
        }),
    };
  }),
);
