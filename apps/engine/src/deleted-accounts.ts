import { registrationIn } from "@ownmcp.dev/core/grant";
import { Duration, Effect, Layer, Stream } from "effect";
import { AccountRegistry, type Registered } from "./accounts.ts";
import { DeviceJournal } from "./platform.ts";
import { Profiles } from "./profiles.ts";
import { Registrations } from "./registrations.ts";
import { IssuerStore } from "./tailscale-route/issuer/issuer.ts";
import { isSame } from "./tailscale-route/issuer/rows.ts";

const clearedEvery = Duration.days(1);

const erasedIn = (rows: ReadonlyArray<Registered>) => rows.flatMap(({ account, held }) => (held?._tag === "Erased" ? [account] : []));

const ignoring = (what: string, work: Effect.Effect<unknown, unknown>) => Effect.catchCause(work, () => Effect.logWarning(`${what} were not cleared now. OwnMCP tries again within a day.`));

export const layerDeletedAccounts = Layer.effectDiscard(
  Effect.gen(function* () {
    const { known, changes } = yield* AccountRegistry;
    const profiles = yield* Profiles;
    const registrations = yield* Registrations;
    const issuer = yield* IssuerStore;
    const journal = yield* DeviceJournal;
    const lifetime = yield* Effect.scope;
    const rights = (accounts: ReadonlyArray<string>) =>
      Effect.andThen(ignoring("The rights of assistants in deleted accounts", profiles.forget(accounts)), ignoring("The rights of private network assistants in deleted accounts", registrations.forget(accounts)));
    const writers = ignoring(
      "The entries of removed assistants",
      Effect.flatMap(issuer.registered, (held) => {
        const isGone = (scope: string) => {
          const writer = registrationIn(scope);
          return writer !== undefined && !held.some(({ registration }) => isSame(registration, writer));
        };
        return journal.use((opened) => opened.forgetWriters(isGone));
      }),
    );
    const daily = Effect.andThen(Effect.andThen(Effect.flatMap(Effect.orElseSucceed(known, () => []), (rows) => rights(erasedIn(rows))), writers), Effect.sleep(clearedEvery));
    yield* issuer.onEnd(({ ended }) => (ended === "registration" ? Effect.asVoid(Effect.forkIn(writers, lifetime)) : Effect.void));
    yield* Effect.forkScoped(Effect.forever(daily));
    yield* Effect.forkScoped(Stream.runForEach(Stream.changesWith(Stream.map(changes, erasedIn), (one, other) => one.join() === other.join()), rights));
  }),
);
