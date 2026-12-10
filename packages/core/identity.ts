import canonicalize from "canonicalize";
import { Effect, type Schema } from "effect";
import { Digest } from "effect/crypto";

export const identityOf = Effect.fnUntraced(function* (content: Schema.JsonObject) {
  const canonical = canonicalize(content);
  if (canonical === undefined) return yield* Effect.die(new Error("The content has no canonical form."));
  const digest = yield* Digest.Digest;
  return yield* digest.digestHex(Digest.sha256, new TextEncoder().encode(canonical));
});
