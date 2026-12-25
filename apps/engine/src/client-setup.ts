import { type LocalClient, localClients, type Registration, type Setup } from "@ownmcp/actions/clients";
import { type StoreOpening, storeStateOf } from "@ownmcp/mirror/credential";
import { Duration, Effect, Exit, Fiber, Option } from "effect";
import { Installed } from "./accounts.ts";
import { ClientConfigurator, programFor, unknownRegistration } from "./clients/configurator.ts";
import type { MirrorState } from "./daemon.ts";
import { Profiles } from "./profiles.ts";
import { mirrorSeen } from "./storage-actions.ts";
import { system } from "./system.ts";

const within = Duration.seconds(1);

const opened = Effect.gen(function* () {
  const opening = yield* Effect.forkDetach(Effect.option(yield* ClientConfigurator));
  return Option.flatten(yield* Effect.timeoutOption(Fiber.join(opening), within));
});

const registrations = Effect.gen(function* () {
  const configurator = yield* opened;
  const profiles = yield* Profiles;
  const admits = (profile: string) => Effect.map(profiles.find(profile), Option.isSome);
  const proven = ({ unsupported }: LocalClient, found: Registration): Effect.Effect<Registration> =>
    found.state !== "valid" || unsupported === undefined
      ? Effect.succeed(found)
      : Effect.map(profiles.find(found.profile), (held) => (Option.exists(held, ({ answeredAt }) => answeredAt !== undefined) ? found : { state: "needs_version_after", build: unsupported.through, profile: found.profile }));
  return yield* Effect.forEach(
    localClients,
    (client) =>
      Option.match(configurator, {
        onNone: () => Effect.succeed(unknownRegistration),
        onSome: ({ registration }) => Effect.flatMap(profiles.chosenFor(programFor(system, client)), (chosen) => registration(client, { chosen, admits })),
      }).pipe(
        Effect.flatMap((found) => proven(client, found)),
        Effect.map((registration) => ({ client: client.id, registration })),
      ),
    { concurrency: "unbounded" },
  );
});

const openingIn = (mirror: MirrorState, account: string): StoreOpening => {
  switch (mirror._tag) {
    case "Absent":
      return "unknown";
    case "Unavailable":
      return storeStateOf(Exit.fail(mirror.cause), true);
    case "Started":
      return mirror.handles.opening(account);
  }
};

const accounts = Effect.gen(function* () {
  const known = yield* (yield* Installed).known;
  const mirror = yield* mirrorSeen;
  return known.map(({ account, state }) => ({ account, session: state === "signedOut" ? ("signed_out" as const) : ("unknown" as const), store: openingIn(mirror, account) }));
}).pipe(
  Effect.timeoutOption(within),
  Effect.orElseSucceed(() => Option.none()),
);

export const showSetup = Effect.map(Effect.all([registrations, accounts], { concurrency: "unbounded" }), ([clients, known]): Setup => ({
  clients,
  ...Option.match(known, { onNone: () => ({}), onSome: (held) => ({ accounts: held }) }),
  relay: "not_configured",
}));
