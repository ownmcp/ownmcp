import { Connected, ConnectRequest } from "@ownmcp.dev/actions/clients";
import { CatalogError } from "@ownmcp.dev/contracts/errors";
import { ClosedProfile } from "@ownmcp.dev/contracts/profile";
import { DateTime, Effect, Schema, SubscriptionRef } from "effect";
import { Command } from "effect/ui";
import { engine, openBundleInClaude, showBundle } from "$lib/shell.ts";
import { programOf } from "./assistant-programs.ts";
import type { ListedProfile } from "./assistant-state.ts";

const asked = { client: ConnectRequest.fields.client, confirmed: Schema.NullOr(ClosedProfile) };

const Uses = Schema.Struct({ usedAt: Schema.Number, answeredAt: Schema.Number });

type Uses = typeof Uses.Type;

export const Connection = Schema.Union([
  Schema.Struct({ step: Schema.Literal("connecting"), ...asked }),
  Schema.Struct({ step: Schema.Literal("answered"), ...asked, at: Schema.Number, profile: Schema.String, before: Uses, result: Connected, handed: Schema.NullOr(Schema.Boolean) }),
  Schema.Struct({ step: Schema.Literal("stopped"), client: asked.client, error: CatalogError }),
]);

export type Connection = typeof Connection.Type;

const latest = Effect.runSync(SubscriptionRef.make<Connection | null>(null));

export const connectionChanges = SubscriptionRef.changes(latest);

const never = -1;

const timeOf = (at: DateTime.Utc | undefined) => (at === undefined ? never : DateTime.toEpochMillis(at));

export const usesOf = (profile: ListedProfile | undefined): Uses => ({ usedAt: timeOf(profile?.usedAt), answeredAt: timeOf(profile?.answeredAt) });

const args = { ...asked, profile: Schema.NullOr(Schema.String) };

export const isExtension = (result: Connected) => result.state === "client_managed" && result.reason === "extension";

const connecting = ({ client, confirmed, profile }: Schema.Struct<typeof args>["Type"]) =>
  Effect.scoped(
    Effect.flatMap(engine, (session) =>
      Effect.gen(function* () {
        const named = confirmed?.id ?? profile;
        const { profiles } = yield* session["client list"]({ profilesOnly: true });
        const result = yield* session["client connect"]({ client, others: confirmed !== null, ...(named === null ? {} : { profile: named }) });
        const connected = ("profile" in result ? result.profile : undefined) ?? named ?? programOf(client).id;
        const handed = isExtension(result) ? yield* openBundleInClaude : null;
        return { result, profile: connected, before: usesOf(profiles.find(({ id }) => id === connected)), handed };
      }),
    ),
  );

export class ConnectAssistant extends Command.Service<ConnectAssistant>()("ownmcp/ConnectAssistant", { args, success: Schema.Boolean }) {
  static readonly layer = this.toLayer((request) =>
    Effect.gen(function* () {
      const { client, confirmed } = request;
      const starts = yield* SubscriptionRef.modify(latest, (now) => (now?.step === "connecting" ? ([false, now] as const) : ([true, { step: "connecting" as const, client, confirmed }] as const)));
      if (!starts) return false;
      yield* Effect.forkDetach(
        Effect.matchEffect(connecting(request), {
          onFailure: (error) => SubscriptionRef.set(latest, { step: "stopped", client, error }),
          onSuccess: (answer) => SubscriptionRef.set(latest, { step: "answered", client, confirmed, at: Date.now(), ...answer }),
        }),
        { startImmediately: true },
      );
      return true;
    }),
  );
}

export class HandBundle extends Command.Service<HandBundle>()("ownmcp/HandBundle", { args: {}, success: Schema.Boolean }) {
  static readonly layer = this.toLayer(() => Effect.tap(openBundleInClaude, (handed) => SubscriptionRef.update(latest, (now) => (now?.step === "answered" ? { ...now, handed } : now))));
}

export class ShowBundle extends Command.Service<ShowBundle>()("ownmcp/ShowBundle", { args: {}, success: Schema.Boolean }) {
  static readonly layer = this.toLayer(() => showBundle);
}

export class ForgetConnection extends Command.Service<ForgetConnection>()("ownmcp/ForgetConnection", { args: {}, success: Schema.Boolean }) {
  static readonly layer = this.toLayer(() => Effect.as(SubscriptionRef.update(latest, (now) => (now?.step === "connecting" ? now : null)), true));
}
