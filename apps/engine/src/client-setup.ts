import { localClients, type Setup } from "@ownmcp/actions/clients";
import type { StoreOpening } from "@ownmcp/mirror/credential";
import { Duration, Effect, Option } from "effect";
import { Installed } from "./accounts.ts";
import { ClientConfigurator, unknownRegistration } from "./clients/configurator.ts";
import type { MirrorState } from "./daemon.ts";
import { Profiles } from "./profiles.ts";
import { mirrorState } from "./storage-actions.ts";

const accountsWithin = Duration.seconds(1);

const registrations = Effect.gen(function* () {
  const configurator = yield* ClientConfigurator;
  const profiles = yield* Profiles;
  const admits = (profile: string) => Effect.map(profiles.find(profile), Option.isSome);
  return yield* Effect.forEach(
    localClients,
    (client) => Effect.map(Option.match(configurator, { onNone: () => Effect.succeed(unknownRegistration), onSome: ({ registration }) => registration(client, admits) }), (registration) => ({ client: client.id, registration })),
    { concurrency: "unbounded" },
  );
});

const openingIn = (mirror: MirrorState, account: string): StoreOpening => {
  switch (mirror._tag) {
    case "Absent":
      return "unknown";
    case "Unavailable":
      return mirror.store;
    case "Started":
      return mirror.handles.opening(account);
  }
};

const accounts = Effect.gen(function* () {
  const known = yield* (yield* Installed).known;
  const mirror = yield* mirrorState;
  return known.map(({ account, state }) => ({ account, session: state === "signedOut" ? ("signed_out" as const) : ("unknown" as const), store: openingIn(mirror, account) }));
}).pipe(
  Effect.timeoutOption(accountsWithin),
  Effect.orElseSucceed(() => Option.none()),
);

export const showSetup = Effect.map(Effect.all([registrations, accounts], { concurrency: "unbounded" }), ([clients, known]): Setup => ({
  clients,
  ...Option.match(known, { onNone: () => ({}), onSome: (held) => ({ accounts: held }) }),
  relay: "not_configured",
}));
