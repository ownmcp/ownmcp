import { Effect, Schema } from "effect";
import type { Authorities } from "../attempt.ts";
import { cooldownUntil, type Limits, type Session, type WriteBinding } from "../dispatcher.ts";
import type { Role, SessionReply, SessionRequest } from "../executor.ts";
import { Throttled, UpstreamChanged } from "../executor.ts";
import type { Schedule } from "../schedule.ts";
import type { WriteTool } from "../tool.ts";
import type { Period } from "../windows.ts";
import { type Answer, ok, type Sent } from "./origin.ts";

type Json = Schema.Json;

export const fixture = "https://fixture.test";
export const granted: Authorities = {
  grant: { principal: { entry: "stdio", profile: "profile-1" }, selection: { kind: "allAccounts", defaultLevel: "readWrite" }, tools: { kind: "all" }, entries: [] },
  accounts: [{ kind: "account", account: "account-a", integration: "fixture" }],
  tools: [{ name: "message_send", effect: "write", integration: "fixture" }],
};

export const session: Session = { account: "account-a", scope: "profile-1", zone: "Etc/UTC", authorities: Effect.succeed(granted) };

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
    ? Effect.flatMap(cooldownUntil(reply), (until) => Effect.fail(new Throttled({ operation: "message.send", until, zeroEffect: reply.headers["x-effect"] === "none" })))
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
