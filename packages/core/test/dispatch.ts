import type { Period } from "@ownmcp.dev/contracts/settings";
import { Effect, Result, Schema } from "effect";
import { cooldownUntil, type Limits, region, type Session, type WriteBinding } from "../dispatcher.ts";
import { type Authorities, type Effect as Access, type Fenced, profileOf, scopeOf } from "../grant.ts";
import type { Role, SessionReply, SessionRequest } from "../executor.ts";
import { Throttled, UpstreamChanged } from "../executor.ts";
import type { Schedule } from "../schedule.ts";
import type { WriteTool } from "../tool.ts";
import { type Answer, ok, type Sent } from "./origin.ts";

type Json = Schema.Json;

export const fixture = "https://fixture.test";

export const principal = Result.getOrThrow(profileOf("profile-1"));

export const grantedFor = (tools: { readonly [name: string]: Access }): Extract<Authorities, { readonly grant: unknown }> => ({
  principal,
  grant: { principal: { entry: "stdio", profile: principal.profile }, selection: { kind: "allAccounts", defaultLevel: "readWrite" }, newTools: "level", known: [], entries: [] },
  accounts: [{ kind: "account", account: "account-a", integration: "fixture" }],
  tools: Object.entries(tools).map(([name, effect]) => ({ name, effect, integration: "fixture" })),
});

export const granted = grantedFor({ message_send: "write", conversation_list: "read", conversation_read: "read" });

export const fencedBy = (authorities: Effect.Effect<Authorities>): Fenced => region((work) => work, authorities);

export const session: Session = { account: "account-a", scope: scopeOf(principal), authorities: fencedBy(Effect.succeed(granted)) };

export interface LimitValues {
  readonly classLimit?: number;
  readonly routeLimit?: number;
  readonly dayLimit?: number;
  readonly window?: Period;
}

export const limitsOf = ({ classLimit = 10, routeLimit = 10, dayLimit = 100, window = "utcDay" }: LimitValues = {}): Limits => ({
  classes: { message: { window, limit: classLimit }, read: { window, limit: classLimit } },
  routes: { send: { perMinute: routeLimit }, read: { perMinute: routeLimit } },
  accountPerDay: dayLimit,
});

export const always: Effect.Effect<Schedule> = Effect.succeed({ on: false, closedDates: [], rules: [] });

const parse = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Json));

export const requestOf =
  (operation: string, method = "GET") =>
  (input: Json): SessionRequest => ({ account: session.account, operation, method, url: `${fixture}/${operation}?input=${encodeURIComponent(JSON.stringify(input))}` });

export const decoded = (operation: string) => (reply: SessionReply) => Effect.mapError(parse(reply.body), () => new UpstreamChanged({ operation }));

const sent = (reply: SessionReply) =>
  reply.status === 429
    ? Effect.flatMap(cooldownUntil(reply), (cooldown) => Effect.fail(new Throttled({ operation: "message.send", ...cooldown, zeroEffect: reply.headers["x-effect"] === "none" })))
    : decoded("message.send")(reply);

export const jsonRole = (operation: string): Role<Json, Json> => ({ request: requestOf(operation), decode: decoded(operation) });

export const Text = Schema.Struct({ text: Schema.String });

export const send = {
  name: "message_send",
  description: "Sends a message.",
  input: Text,
  output: Text,
  annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  journaled: true,
} as const satisfies WriteTool;

export const writeBinding: WriteBinding = {
  output: send.output,
  operation: "message.send",
  origin: fixture,
  class: "message",
  route: "send",
  weight: 1,
  allowance: { invocation: 3, roles: { "conversation.live": 1, "csrf.token": 1, "message.send": 1 } },
  task: {
    kind: "tokenThenWrite",
    live: { request: requestOf("conversation.live"), decode: (reply) => Effect.succeed(reply.body) },
    token: jsonRole("csrf.token"),
    write: { request: ({ input }) => ({ ...requestOf("message.send", "POST")(input), body: JSON.stringify(input) }), decode: sent },
    target: () => "c1",
  },
};

export const keys = (length: number) => JSON.stringify(Array.from({ length }, (_, index) => `c${index}`));

export const site =
  (special: (sent: Sent) => Answer | undefined = () => undefined) =>
  (sent: Sent): Answer => {
    const answered = special(sent);
    if (answered !== undefined) return answered;
    switch (sent.request.operation) {
      case "conversation.list":
        return ok(keys(5));
      case "conversation.live":
        return ok("c1");
      case "csrf.token":
        return ok(JSON.stringify("t1"));
      case "message.send":
        return ok(JSON.stringify({ text: "sent" }));
      default:
        return ok(JSON.stringify({ id: "c" }));
    }
  };
