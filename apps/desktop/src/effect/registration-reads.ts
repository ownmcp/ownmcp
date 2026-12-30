import { ClientRegistration, RegistrationsUnread } from "@ownmcp.dev/actions/registry";
import { CatalogError } from "@ownmcp.dev/contracts/errors";
import { Effect, Fiber, Result, Schema } from "effect";
import { Command } from "effect/ui";
import { engine } from "$lib/shell.ts";
import { missingRegistration } from "./catalog.ts";
import { nextRead, noteListed, noteOpened } from "./registration-seen.ts";

export const Unread = Schema.Struct({ unread: RegistrationsUnread });

export const RegistrationRead = Schema.Union([Schema.Struct({ registration: ClientRegistration }), Unread]);

export type RegistrationRead = typeof RegistrationRead.Type;

type Registrations = typeof Unread.Type | { readonly registrations: ReadonlyArray<ClientRegistration> };

const listRegistrations = Effect.scoped(
  Effect.flatMap(engine, (client) => Effect.map(client["client list"]({}), ({ registrations, registrationsUnread = "unknown" }): Registrations => (registrations === undefined ? { unread: registrationsUnread } : { registrations }))),
);

export const readRegistrations = Effect.suspend(() => {
  const read = nextRead();
  return Effect.tap(listRegistrations, (answer) => ("unread" in answer ? Effect.void : noteListed(answer.registrations.map(({ clientId }) => clientId), read)));
});

const unknown: CatalogError = { _tag: "InputInvalid", details: [{ origin: "core", text: "OwnMCP holds no access for this assistant." }], paths: ["/registration"] };

export const readRegistration = (clientId: string) =>
  Effect.flatMap(readRegistrations, (read): Effect.Effect<RegistrationRead, CatalogError> => {
    if ("unread" in read) return Effect.succeed(read);
    const registration = read.registrations.find((held) => held.clientId === clientId);
    return registration === undefined ? Effect.fail(unknown) : Effect.succeed({ registration });
  });

export const openRegistration = (clientId: string) =>
  Effect.flatMap(readRegistration(clientId), (read) => Effect.map("unread" in read ? Effect.succeed(false) : noteOpened(clientId), (isNew) => ({ read, isNew })));

export const Removal = Schema.Struct({ removed: Schema.Array(Schema.String), kept: Schema.Array(Schema.String), error: Schema.NullOr(CatalogError) });

export type Removal = typeof Removal.Type;

const remove = (registration: string) => Effect.scoped(Effect.flatMap(engine, (client) => client["client remove"]({ registration })));

const removeEach = (registrations: ReadonlyArray<string>) =>
  Effect.map(
    Effect.forEach(registrations, (clientId) => Effect.map(Effect.result(remove(clientId)), (answer) => ({ clientId, error: Result.isFailure(answer) && !missingRegistration(answer.failure) ? answer.failure : null }))),
    (ended): Removal => ({
      removed: ended.filter(({ error }) => error === null).map(({ clientId }) => clientId),
      kept: ended.filter(({ error }) => error !== null).map(({ clientId }) => clientId),
      error: ended.find(({ error }) => error !== null)?.error ?? null,
    }),
  );

export class RemoveRegistrations extends Command.Service<RemoveRegistrations>()("ownmcp/RemoveRegistrations", { args: { registrations: Schema.Array(Schema.String) }, success: Removal }) {
  static readonly layer = this.toLayer(({ registrations }) => Effect.flatMap(Effect.forkDetach(removeEach(registrations), { startImmediately: true }), Fiber.join));
}
