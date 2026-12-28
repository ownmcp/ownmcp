import { Clock, Effect, Option, Schema } from "effect";
import { HttpServerResponse } from "effect/http";
import { scope } from "../checks.ts";
import { asJson, badRequest, invalidGrant } from "./answers.ts";
import { Bindings, type Code, type Codes, isProven, type Presented } from "./codes.ts";
import type { Issuer } from "./issuer.ts";
import { isRepeated, namesResource, scopesOf, valueOf } from "./parameters.ts";
import { digestOf, type OwnerBinding, repeatWindow, type Secrets } from "./rows.ts";
import { type Random, secretFrom } from "./secrets.ts";

type Pair = Secrets & { readonly expiresAt: number };

const verifierShape = /^[A-Za-z0-9._~-]{43,128}$/;

const refused = asJson(invalidGrant);

const invalidTarget = asJson(badRequest("invalid_target", "The request has to name the address of this MCP server once as its resource."));

const invalidRequest = (reason: string) => asJson(badRequest("invalid_request", reason));

const encodeBindings = Schema.encodeSync(Bindings);

const decodeBindings = Schema.decodeUnknownOption(Bindings);

const answerOf = ({ access, refresh, expiresAt }: Pair) =>
  Effect.map(Clock.currentTimeMillis, (now) =>
    HttpServerResponse.jsonUnsafe({ access_token: access, token_type: "Bearer", expires_in: Math.floor((expiresAt - now) / 1000), refresh_token: refresh, scope }, { headers: { pragma: "no-cache" } }),
  );

const keptAnswers = (issuer: Issuer) =>
  Effect.gen(function* () {
    const lifetime = yield* Effect.scope;
    const kept = new Map<string, Pair & { readonly clientId: string }>();
    yield* issuer.onEnd(({ registration }) =>
      Effect.sync(() => {
        for (const [spent, { clientId }] of kept) if (clientId === registration.clientId) kept.delete(spent);
      }),
    );
    return {
      keep: (refresh: string, clientId: string, pair: Pair) =>
        Effect.suspend(() => {
          const spent = digestOf(refresh);
          kept.set(spent, { ...pair, clientId });
          return Effect.asVoid(Effect.forkIn(Effect.delay(Effect.sync(() => kept.delete(spent)), repeatWindow), lifetime));
        }),
      find: (refresh: string) => kept.get(digestOf(refresh)),
    };
  });

export const makeToken = (issuer: Issuer, binding: OwnerBinding, codes: Codes, random: Random) =>
  Effect.gen(function* () {
    const { keep, find } = yield* keptAnswers(issuer);
    const pair = Effect.all({ access: secretFrom(random), refresh: secretFrom(random) });

    const replayed = (code: string, presented: Presented) =>
      Effect.gen(function* () {
        const receipt = yield* issuer.receiptOf(code);
        if (Option.isNone(receipt)) return refused;
        const { registration, family, bindings } = receipt.value;
        const proof = decodeBindings(bindings);
        if (Option.isSome(proof) && isProven({ registration, proof: proof.value }, binding.issuer, presented)) yield* issuer.close(registration, family);
        return refused;
      });

    const redeemed = (code: string, { registration, generation, family, proof, until }: Code, presented: Presented) =>
      Effect.gen(function* () {
        const secrets = yield* pair;
        const started = yield* issuer.start({ ...secrets, registration, generation, family, code, bindings: encodeBindings(proof), codeUntil: until });
        if (started._tag === "Redeemed") return yield* replayed(code, presented);
        return started._tag === "Started" ? yield* answerOf({ ...secrets, expiresAt: started.bearer.expiresAt }) : refused;
      });

    const exchange = (parameters: URLSearchParams) =>
      Effect.gen(function* () {
        const [code, clientId, verifier] = [valueOf(parameters, "code"), valueOf(parameters, "client_id"), valueOf(parameters, "code_verifier")];
        if (code === undefined || clientId === undefined || verifier === undefined || !verifierShape.test(verifier)) return invalidRequest("The exchange needs code, client_id and a code_verifier of 43 to 128 characters.");
        if (!namesResource(parameters, binding.resource)) return invalidTarget;
        const presented = { clientId, verifier, redirect: valueOf(parameters, "redirect_uri") };
        const held = codes.find(code);
        if (Option.isNone(held)) return yield* replayed(code, presented);
        return isProven(held.value, binding.issuer, presented) ? yield* redeemed(code, held.value, presented) : refused;
      });

    const renew = (parameters: URLSearchParams) =>
      Effect.gen(function* () {
        const [refresh, clientId] = [valueOf(parameters, "refresh_token"), valueOf(parameters, "client_id")];
        if (refresh === undefined || clientId === undefined) return invalidRequest("The renewal needs refresh_token and client_id.");
        if (!namesResource(parameters, binding.resource)) return invalidTarget;
        if (scopesOf(parameters).some((name) => name !== scope)) return asJson(badRequest("invalid_scope", `The one scope is ${scope}.`));
        const next = yield* pair;
        let answer: Pair | undefined;
        yield* issuer.rotate({ registration: { issuer: binding.issuer, clientId }, refresh, next }, (rotated) => {
          if (rotated._tag === "Rotated") {
            answer = { ...next, expiresAt: rotated.bearer.expiresAt };
            return keep(refresh, clientId, answer);
          }
          return Effect.sync(() => {
            if (rotated._tag === "Repeated") answer = find(refresh);
          });
        });
        return answer === undefined ? refused : yield* answerOf(answer);
      });

    return (parameters: URLSearchParams) => {
      if (isRepeated(parameters)) return Effect.succeed(invalidRequest("A parameter is repeated."));
      switch (valueOf(parameters, "grant_type")) {
        case undefined:
          return Effect.succeed(invalidRequest("The request needs grant_type."));
        case "authorization_code":
          return exchange(parameters);
        case "refresh_token":
          return renew(parameters);
        default:
          return Effect.succeed(asJson(badRequest("unsupported_grant_type", "The grant types are authorization_code and refresh_token.")));
      }
    };
  });
