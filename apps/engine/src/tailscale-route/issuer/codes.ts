import { timingSafeEqual } from "node:crypto";
import type { Registration } from "@ownmcp.dev/contracts/grant";
import { Clock, Duration, Effect, Option, Schema } from "effect";
import { digestOf, isSame } from "./rows.ts";
import { type Random, secretFrom } from "./secrets.ts";

export const codeLifetime = Duration.toMillis("60 seconds");

export const Proof = Schema.Struct({ redirect: Schema.String, challenge: Schema.String });

export type Proof = typeof Proof.Type;

export const Bindings = Schema.fromJsonString(Proof);

export type Code = { readonly registration: Registration; readonly generation: number; readonly family: string | undefined; readonly proof: Proof; readonly until: number };

export type Codes = { readonly issue: (code: Omit<Code, "until">, random: Random) => Effect.Effect<string>; readonly find: (code: string) => Option.Option<Code> };

export const makeCodes = (issued: Effect.Effect<unknown>): Codes => {
  const held = new Map<string, Code>();
  return {
    issue: (code, random) =>
      Effect.gen(function* () {
        const [secret, now] = [yield* secretFrom(random), yield* Clock.currentTimeMillis];
        for (const [digest, { until }] of held) if (until <= now) held.delete(digest);
        held.set(digestOf(secret), { ...code, until: now + codeLifetime });
        yield* issued;
        return secret;
      }),
    find: (code) => Option.fromUndefinedOr(held.get(digestOf(code))),
  };
};

export type Presented = { readonly clientId: string; readonly verifier: string; readonly redirect: string | undefined };

export const isProven = ({ registration, proof }: Pick<Code, "registration" | "proof">, issuer: string, { clientId, verifier, redirect }: Presented) =>
  isSame(registration, { issuer, clientId }) && (redirect === undefined || redirect === proof.redirect) && timingSafeEqual(Buffer.from(digestOf(verifier)), Buffer.from(proof.challenge));
