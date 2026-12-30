import { ConnectRequest, Disconnected } from "@ownmcp.dev/actions/clients";
import { CatalogError } from "@ownmcp.dev/contracts/errors";
import { Effect, Schema, Stream, SubscriptionRef } from "effect";
import { Command } from "effect/ui";
import { engine } from "$lib/shell.ts";
import { type LocalClientId, programOf } from "./assistant-programs.ts";

const Client = ConnectRequest.fields.client;

const asked = { client: Client, confirmed: Schema.NullOr(Schema.Array(Schema.String)), before: Schema.NullOr(Disconnected) };

export const Disconnection = Schema.Union([
  Schema.Struct({ step: Schema.Literal("disconnecting"), ...asked, late: Schema.Boolean }),
  Schema.Struct({ step: Schema.Literal("answered"), client: Client, result: Disconnected }),
  Schema.Struct({ step: Schema.Literal("stopped"), ...asked, error: CatalogError }),
]);

export type Disconnection = typeof Disconnection.Type;

const all = Effect.runSync(SubscriptionRef.make<ReadonlyMap<string, Disconnection>>(new Map()));

export const othersIn = (error: CatalogError) => (error._tag === "InputInvalid" ? error.alsoEnds : undefined);

export const Running = Schema.Struct({ program: Schema.String, step: Schema.Literals(["disconnecting", "answered", "asked", "stopped"]) });

const stepOf = (disconnection: Disconnection): (typeof Running.Type)["step"] => (disconnection.step === "stopped" && othersIn(disconnection.error) !== undefined ? "asked" : disconnection.step);

export const disconnections = Stream.map(SubscriptionRef.changes(all), (held) => [...held].map(([program, disconnection]) => ({ program, step: stepOf(disconnection) })));

export const disconnectionOf = (client: LocalClientId) => Stream.changes(Stream.map(SubscriptionRef.changes(all), (held) => held.get(programOf(client).id) ?? null));

const put = (disconnection: Disconnection) => SubscriptionRef.update(all, (held) => new Map(held).set(programOf(disconnection.client).id, disconnection));

const soon = "5 seconds";

export class DisconnectAssistant extends Command.Service<DisconnectAssistant>()("ownmcp/DisconnectAssistant", { args: asked, success: Schema.Boolean }) {
  static readonly layer = this.toLayer((request) =>
    Effect.gen(function* () {
      const { client, confirmed } = request;
      const { id } = programOf(client);
      const working = { step: "disconnecting" as const, ...request, late: false };
      const starts = yield* SubscriptionRef.modify(all, (held) => (held.get(id)?.step === "disconnecting" ? ([false, held] as const) : ([true, new Map(held).set(id, working)] as const)));
      if (!starts) return false;
      const undoing = Effect.scoped(Effect.flatMap(engine, (session) => session["client undo"]({ client, others: confirmed !== null })));
      yield* Effect.forkDetach(
        Effect.matchEffect(Effect.raceFirst(undoing, Effect.andThen(Effect.sleep(soon), Effect.andThen(put({ ...working, late: true }), Effect.never))), {
          onFailure: (error) => put({ step: "stopped", ...request, error }),
          onSuccess: (result) => put({ step: "answered", client, result }),
        }),
        { startImmediately: true },
      );
      return true;
    }),
  );
}

export class ForgetDisconnection extends Command.Service<ForgetDisconnection>()("ownmcp/ForgetDisconnection", { args: { client: Client }, success: Schema.Boolean }) {
  static readonly layer = this.toLayer(({ client }) => {
    const { id } = programOf(client);
    return Effect.as(
      SubscriptionRef.update(all, (held) => (held.get(id)?.step === "disconnecting" ? held : new Map([...held].filter(([program]) => program !== id)))),
      true,
    );
  });
}
