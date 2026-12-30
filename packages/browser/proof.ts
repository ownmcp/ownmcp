import { cooldownUntil } from "@ownmcp.dev/core/dispatcher";
import { type DecodeFailure, type ExecutorFailure, type Identity, type ProbeRole, type Proof, ProofFailed, SessionChanged, type SessionReply, type SessionRequest, Throttled, UpstreamChanged } from "@ownmcp.dev/core/executor";
import { Effect, Option, Schema } from "effect";

const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

const subjectAt = (value: unknown, path: ReadonlyArray<string>): string | undefined => {
  let current = value;
  for (const key of path) {
    if (typeof current !== "object" || current === null || !(key in current)) return undefined;
    current = Reflect.get(current, key);
  }
  return typeof current === "string" ? current : undefined;
};

const subjectOf = (body: string, path: ReadonlyArray<string>) => Option.getOrUndefined(Option.map(decodeJson(body), (value) => subjectAt(value, path)));

export const qualified = (identity: Identity, request: SessionRequest, send: boolean, effect: "read" | "write") =>
  identity._tag === "Anonymous" ? send && effect === "read" && request.subject === undefined : effect === "read" || (request.subject !== undefined && "provider" in request.subject);

const sameRecord = <A>(left: Readonly<Record<string, A>> | undefined, right: Readonly<Record<string, A>> | undefined, equal: (a: A, b: A) => boolean) => {
  const [first, second] = [Object.entries(left ?? {}), right ?? {}];
  return first.length === Object.keys(second).length && first.every(([key, value]) => key in second && equal(value, Reflect.get(second, key)));
};

export const sameRequest = (left: SessionRequest, right: SessionRequest) =>
  left.operation === right.operation &&
  left.method === right.method &&
  left.url === right.url &&
  left.body === right.body &&
  sameRecord(left.headers, right.headers, (a, b) => a === b) &&
  sameRecord(left.cookieHeaders, right.cookieHeaders, (a, b) => a.cookie === b.cookie && a.transform === b.transform);

export const wrapped = (failure: DecodeFailure): ExecutorFailure => {
  switch (failure._tag) {
    case "Rejected":
    case "Redirected":
    case "UpstreamChanged":
    case "Throttled":
      return new ProofFailed({ failure });
    case "CommittedUnreadable":
      return new ProofFailed({ failure: new UpstreamChanged({ operation: failure.operation }) });
    case "OriginDenied":
    case "SessionChanged":
    case "SessionUnavailable":
      return failure;
  }
};

export const proofIn = (reply: SessionReply, probe: ProbeRole, operation: string): Effect.Effect<Proof, ExecutorFailure> =>
  reply.status === 429
    ? Effect.flatMap(cooldownUntil(reply), (cooldown) => Effect.fail(new ProofFailed({ failure: new Throttled({ operation, ...cooldown, zeroEffect: true }) })))
    : Effect.mapError(probe.decode(reply, undefined), wrapped);

export type Asked<E, R> = {
  readonly identity: Identity;
  readonly request: SessionRequest;
  readonly effect: "read" | "write";
  readonly again: Effect.Effect<unknown, E, R>;
};

export const returned = <E, R>(reply: SessionReply, { identity, request, effect, again }: Asked<E, R>): Effect.Effect<SessionReply, E | SessionChanged, R> =>
  Effect.gen(function* () {
    const { subject } = request;
    const changed = new SessionChanged({ account: request.account });
    if (effect === "read" && subject !== undefined && "provider" in subject && reply.status === subject.mismatch) return yield* changed;
    if (reply.status < 200 || reply.status >= 300) return reply;
    if (subject === undefined && identity._tag !== "Anonymous") yield* again;
    if (subject !== undefined && "reply" in subject && (identity._tag !== "Subject" || subjectOf(reply.body, subject.reply) !== identity.subject)) return yield* changed;
    return reply;
  });
