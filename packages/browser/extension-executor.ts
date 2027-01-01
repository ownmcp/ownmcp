import { ceilings } from "@ownmcp.dev/core/dispatcher";
import {
  CeilingReached,
  type ExecutorFailure,
  type Identity,
  OriginDenied,
  type ProbeRole,
  type Proof,
  ProofFailed,
  proves,
  Redirected,
  ReplyLost,
  SessionChanged,
  type SessionReply,
  type SessionRequest,
  SessionUnavailable,
  UpstreamChanged,
} from "@ownmcp.dev/core/executor";
import { type EncodeFailure, maxBodyBytes, type RequestOutcome, type ToExtension } from "@ownmcp.dev/protocol/companion";
import { Clock, Duration, Effect, Fiber, Option, Semaphore } from "effect";
import type { AccountExecutor, Watched } from "./executor.ts";
import { proofIn, qualified, returned, sameRequest } from "./proof.ts";

const openRequests = 72;

const answerMargin = 5_000;

export type ExtensionCall = Omit<Extract<ToExtension, { readonly tag: "request" }>, "version" | "direction" | "generation" | "tag" | "kind" | "id">;

export type PortLost = { readonly _tag: "PortLost"; readonly handedOver: boolean };

export type ExtensionPort = {
  readonly ended: Effect.Effect<void>;
  readonly request: (call: ExtensionCall) => Effect.Effect<RequestOutcome, PortLost | EncodeFailure>;
};

export type ExtensionProbe = {
  readonly account: string;
  readonly origin: string;
  readonly proof: ProbeRole;
  readonly bodyCeiling?: number;
  readonly timeLimit?: number;
};

export type ProbeReply = { readonly document: string; readonly reply: SessionReply };

export type ExtensionBinding = ExtensionProbe & {
  readonly identity: Extract<Identity, { readonly _tag: "Subject" }>;
  readonly picked: ProbeReply;
};

export type ExtensionLine = {
  readonly probe: (probe: ExtensionProbe, watched: Watched) => Effect.Effect<ProbeReply & { readonly proof: Proof }, ExecutorFailure>;
  readonly bind: (binding: ExtensionBinding) => AccountExecutor<"companion">;
};

type Guarded = Watched & Pick<SessionRequest, "notAfter">;

type Sending = {
  readonly request: SessionRequest;
  readonly body: Uint8Array | undefined;
  readonly send: boolean;
  readonly mayWrite: boolean;
  readonly document: string | undefined;
  readonly watched: Watched;
};

type Answered = Exclude<RequestOutcome, { readonly kind: "reply" }> | ({ readonly kind: "reply" } & ProbeReply);

const answeredOf = (outcome: RequestOutcome): Answered =>
  outcome.kind === "reply" ? { kind: "reply", document: outcome.document, reply: { status: outcome.status, headers: outcome.headers, body: new TextDecoder().decode(Uint8Array.fromBase64(outcome.body)) } } : outcome;

const headersOf = ({ headers = {}, body }: SessionRequest) => (body === undefined || Object.keys(headers).some((name) => name.toLowerCase() === "content-type") ? headers : { ...headers, "Content-Type": "text/plain;charset=UTF-8" });

const bodyOf = ({ operation, body }: SessionRequest) => {
  const bytes = body === undefined ? undefined : new TextEncoder().encode(body);
  return bytes !== undefined && bytes.byteLength > maxBodyBytes ? Effect.fail(new CeilingReached({ operation, ceiling: "body" })) : Effect.succeed(bytes);
};

const lineOver = (port: ExtensionPort, places: Semaphore.Semaphore): ExtensionLine => {
  const hasEnded = Effect.raceFirst(Effect.as(port.ended, true), Effect.succeed(false));

  const asked = ({ account, origin, bodyCeiling = ceilings.bodyBytes, timeLimit = ceilings.timeMs }: ExtensionProbe, { request, body, send, mayWrite, document, watched }: Sending): Effect.Effect<Answered, ExecutorFailure> =>
    Effect.gen(function* () {
      const changed = new SessionChanged({ account });
      const lost = new ReplyLost({ operation: request.operation });
      const live = Effect.flatMap(hasEnded, (ended) => (ended ? Effect.fail(changed) : Effect.void));
      const deadline = Math.min((yield* Clock.currentTimeMillis) + timeLimit, request.notAfter ?? Number.POSITIVE_INFINITY);
      const left = Effect.map(Clock.currentTimeMillis, (now) => deadline - now);
      let holds = false;
      const take = Effect.uninterruptibleMask((restore) => Effect.andThen(restore(Semaphore.take(places, 1)), Effect.sync(() => void (holds = true))));
      const giveBack = Effect.suspend(() => (holds ? Effect.asVoid(Semaphore.release(places, 1)) : Effect.void));

      const waited = Effect.gen(function* () {
        yield* live;
        yield* Effect.timeoutOption(take, Duration.millis(Math.max(0, yield* left)));
        if (!holds) return yield* changed;
        yield* live;
        yield* watched.unpaused ?? Effect.void;
        const rest = yield* left;
        return rest > 0 ? rest : yield* changed;
      });

      const answering = (rest: number) =>
        port.request({
          origin,
          method: request.method,
          url: request.url,
          headers: headersOf(request),
          cookieHeaders: request.cookieHeaders ?? {},
          ceiling: bodyCeiling,
          timeLimit: rest,
          send,
          ...(document === undefined ? {} : { document }),
          ...(body === undefined ? {} : { body: body.toBase64() }),
          ...(request.notAfter === undefined ? {} : { notAfter: request.notAfter }),
        }).pipe(Effect.timeoutOption(Duration.millis(rest + answerMargin)), Effect.interruptible, Effect.ensuring(giveBack));

      const outcome = yield* Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const rest = yield* Effect.onError(restore(waited), () => giveBack);
          return yield* restore(Fiber.join(yield* Effect.forkDetach(answering(rest))));
        }),
      ).pipe(Effect.catchTags({ PortLost: ({ handedOver }) => Effect.fail(mayWrite && handedOver ? lost : changed), MessageInvalid: () => Effect.fail(changed), VersionUnknown: () => Effect.fail(changed), TagUnknown: () => Effect.fail(changed), DirectionWrong: () => Effect.fail(changed), BodyTooLarge: () => Effect.fail(changed), MessageTooLarge: () => Effect.fail(changed) }));
      if (Option.isNone(outcome)) return yield* lost;
      const answered = answeredOf(outcome.value);
      if (answered.kind === "reply") yield* watched.heard?.(answered.reply) ?? Effect.void;
      if (document !== undefined && "document" in answered && answered.document !== document) return yield* mayWrite ? lost : changed;
      return answered;
    });

  const probed = (probe: ExtensionProbe, document: string | undefined, { notAfter, ...watched }: Guarded) =>
    Effect.gen(function* () {
      const request = { ...probe.proof.request(), ...(notAfter === undefined ? {} : { notAfter }) };
      const { operation } = request;
      const changed = new SessionChanged({ account: probe.account });
      const answered = yield* Effect.catchTag(asked(probe, { request, body: yield* bodyOf(request), send: true, mayWrite: false, document, watched }), "ReplyLost", () => Effect.fail(changed));
      switch (answered.kind) {
        case "reply":
          return { document: answered.document, reply: answered.reply, proof: yield* proofIn(answered.reply, probe.proof, operation) };
        case "originDenied":
          return yield* new OriginDenied({ operation });
        case "cookieMissing":
        case "headerRefused":
          return yield* new ProofFailed({ failure: new UpstreamChanged({ operation, derived: answered.header }) });
        case "redirected":
          return yield* new ProofFailed({ failure: new Redirected({ operation }) });
        case "expired":
        case "timeout":
        case "failed":
          return yield* new ProofFailed({ failure: new ReplyLost({ operation }) });
        case "ready":
        case "noDocument":
        case "documentGone":
        case "bodyTooLarge":
          return yield* changed;
      }
    });

  const bind = (binding: ExtensionBinding): AccountExecutor<"companion"> => {
    const { account, identity, picked } = binding;
    const { document } = picked;
    const probe = binding.proof.request();
    const changed = new SessionChanged({ account });
    let unused: ProbeReply | undefined = picked;

    const proved = (watched: Guarded) => Effect.flatMap(probed(binding, document, watched), ({ reply, proof }) => (proves(identity, proof) ? Effect.succeed(reply) : Effect.fail(changed)));

    const fromPick = Effect.sync(() => {
      const first = unused;
      unused = undefined;
      return first?.reply;
    });

    const run = (request: SessionRequest, send: boolean, effect: "read" | "write"): Effect.Effect<SessionReply | undefined, ExecutorFailure> =>
      Effect.gen(function* () {
        const { operation } = request;
        if (!qualified(identity, request, send, effect)) return yield* new UpstreamChanged({ operation });
        if (request.account !== account) return yield* changed;
        const body = yield* bodyOf(request);
        const isProbe = send && effect === "read" && sameRequest(request, probe);
        const first = yield* fromPick;
        if (first !== undefined && isProbe) {
          if (yield* hasEnded) return yield* changed;
          yield* request.unpaused ?? Effect.void;
        }
        const proof = first ?? (yield* proved(request));
        const answered: Answered = isProbe ? { kind: "reply", document, reply: proof } : yield* asked(binding, { request, body, send, mayWrite: send && effect === "write", document, watched: request });
        switch (answered.kind) {
          case "reply":
            return yield* returned(answered.reply, { identity, request, effect, again: proved(request) });
          case "ready":
            return undefined;
          case "originDenied":
            return yield* new OriginDenied({ operation });
          case "noDocument":
            return yield* new SessionUnavailable({ account });
          case "documentGone":
            return yield* changed;
          case "cookieMissing":
          case "headerRefused":
            return yield* new UpstreamChanged({ operation, derived: answered.header });
          case "expired":
          case "timeout":
          case "failed":
            return yield* new ReplyLost({ operation });
          case "redirected":
            return yield* new Redirected({ operation });
          case "bodyTooLarge":
            return yield* new CeilingReached({ operation, ceiling: "body" });
        }
      });

    const replied = (request: SessionRequest, effect: "read" | "write") => Effect.flatMap(run(request, true, effect), (reply) => (reply === undefined ? Effect.fail(new ReplyLost({ operation: request.operation })) : Effect.succeed(reply)));

    return {
      name: "companion",
      prepare: (request) => Effect.asVoid(run(request, false, "write")),
      read: (request) => replied(request, "read"),
      write: (request) => replied(request, "write"),
    };
  };

  return { probe: (probe, watched) => probed(probe, undefined, watched), bind };
};

export const openExtensionLine = (port: ExtensionPort) => Effect.map(Semaphore.make(openRequests), (places) => lineOver(port, places));
