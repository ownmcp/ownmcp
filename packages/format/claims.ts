import { Effect, Result, Schema } from "effect";
import { Digest } from "effect/crypto";
import { decodedFile, fileRefusals, type ReplayCase } from "./cases.ts";
import { casesFile } from "./directory.ts";
import type { CompiledRecipe, Refusals } from "./document.ts";
import { canonicalJson } from "./json.ts";
import { runCases } from "./replay.ts";
import type { Json } from "./source.ts";

export const claimsFormat = "ownmcp.evidence";
export const claimsVersion = 1;

const Text = Schema.NonEmptyString;
const Sha256 = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u));
const isInstant = (text: string) => /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/u.test(text) && !Number.isNaN(Date.parse(text));
const Instant = Schema.String.check(Schema.makeFilter(isInstant, { expected: "an instant in UTC, such as 2027-03-12T00:00:00Z" }));

const Assertion = Schema.Struct({ provider: Text, surface: Text, sourceRevision: Text, field: Text, readAt: Instant, reviewBy: Instant });

const Claim = Schema.Struct({
  id: Text,
  suite: Schema.Literal(casesFile),
  case: Text,
  caseSha256: Sha256,
  expectation: Schema.Struct({ basis: Text, sha256: Sha256 }),
  integrationRevision: Text,
  transformationRevision: Text,
  maintainer: Text,
  source: Schema.Struct({ class: Schema.Literals(["generated", "hand-authored", "publication", "observation"]), reference: Text }),
  assertions: Schema.Array(Assertion),
});

export const Claims = Schema.Struct({ format: Schema.Literal(claimsFormat), version: Schema.Literal(claimsVersion), entries: Schema.Array(Claim) }).annotate({ identifier: "Claims" });
export type Claims = typeof Claims.Type;

export interface ClaimVerdict {
  readonly id: string;
  readonly case: string;
  readonly state: "current" | "expired" | "failed";
  readonly reviewBy?: string;
  readonly reasons: ReadonlyArray<string>;
}

export interface ClaimReport {
  readonly entries: ReadonlyArray<ClaimVerdict>;
  readonly uncovered: ReadonlyArray<string>;
}

const decode = decodedFile("entries", Claims);
const { refusalAt, failed } = fileRefusals("entries");

export const validateClaims = (bytes: Uint8Array): Result.Result<Claims, Refusals> =>
  Result.flatMap(decode(bytes), (claims) => {
    const seen = new Set<string>();
    const refusals = claims.entries.flatMap(({ id, source, assertions }, index) => {
      const repeated = seen.has(id);
      seen.add(id);
      const provider = source.class === "publication" || source.class === "observation";
      return [
        ...(repeated ? [refusalAt(["entries", index, "id"], `the id ${id} appears twice`)] : []),
        ...(provider && assertions.length === 0 ? [refusalAt(["entries", index, "assertions"], `an entry from a ${source.class} names what it read from the provider`)] : []),
      ];
    });
    return refusals.length === 0 ? Result.succeed(claims) : failed(refusals);
  });

const sha256Of = (value: Json) => Effect.flatMap(Digest.Digest, (digest) => digest.digestHex(Digest.sha256, new TextEncoder().encode(canonicalJson(value))));

const expectationOf = ({ expect, then = [] }: ReplayCase): Json => [expect, ...then.map((call) => call.expect)];

export interface HeldCase {
  readonly value: Json;
  readonly expectation: Json;
  readonly passed: boolean;
}

export interface ClaimScope {
  readonly owner: string;
  readonly command: string;
  readonly revisions?: ReadonlyMap<string, string>;
}

export const judgeClaims = (cases: ReadonlyMap<string, HeldCase>, { entries }: Claims, now: number, { owner, command, revisions = new Map() }: ClaimScope) =>
  Effect.gen(function* () {
    const held = new Map(
      yield* Effect.forEach(cases, ([name, { value, expectation, passed }]) =>
        Effect.gen(function* () {
          const [caseSha256, expectationSha256] = [yield* sha256Of(value), yield* sha256Of(expectation)];
          return [name, { caseSha256, expectationSha256, passed }] as const;
        }),
      ),
    );
    const checked = entries.map((entry): ClaimVerdict => {
      const found = held.get(entry.case);
      const reasons =
        found === undefined
          ? [`the ${owner} has no case ${entry.case}`]
          : [
              ...(found.caseSha256 === entry.caseSha256 ? [] : [`the case has the SHA-256 ${found.caseSha256}`]),
              ...(found.expectationSha256 === entry.expectation.sha256 ? [] : [`the expectation has the SHA-256 ${found.expectationSha256}`]),
              ...(found.passed ? [] : [`the case fails in ${command}`]),
            ];
      const moved = entry.assertions.flatMap(({ provider, sourceRevision }) => {
        const revision = revisions.get(provider);
        return revision === undefined || revision === sourceRevision ? [] : [`the entry was read at ${provider} ${sourceRevision}, and the cases name ${revision}`];
      });
      const [reviewBy] = entry.assertions.map((assertion) => assertion.reviewBy).toSorted((left, right) => Date.parse(left) - Date.parse(right));
      const expired = moved.length > 0 || (reviewBy !== undefined && now >= Date.parse(reviewBy));
      return { id: entry.id, case: entry.case, state: reasons.length > 0 ? "failed" : expired ? "expired" : "current", ...(reviewBy === undefined ? {} : { reviewBy }), reasons: [...reasons, ...new Set(moved)] };
    });
    const named = new Set(entries.map((entry) => entry.case));
    return { entries: checked, uncovered: [...held.keys()].filter((name) => !named.has(name)) } satisfies ClaimReport;
  }).pipe(Effect.provide(Digest.layerWebCrypto));

export const heldCases = (recipe: CompiledRecipe, cases: ReadonlyArray<ReplayCase>): Effect.Effect<ReadonlyMap<string, HeldCase>> =>
  Effect.map(runCases(recipe, cases), (verdicts) => new Map(cases.map((replayCase, index) => [`${replayCase.tool}/${replayCase.id}`, { value: replayCase, expectation: expectationOf(replayCase), passed: verdicts[index]?.passed === true }] as const)));

export const checkClaims = (recipe: CompiledRecipe, cases: ReadonlyArray<ReplayCase>, claims: Claims, now: number) =>
  Effect.flatMap(heldCases(recipe, cases), (held) => judgeClaims(held, claims, now, { owner: "recipe", command: "recipe test" }));
