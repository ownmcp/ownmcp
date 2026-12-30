import type { BrowserFailure } from "@ownmcp.dev/browser/errors";
import type { Event } from "@ownmcp.dev/browser/supervisor";
import type { ProbeRole, SessionReply } from "@ownmcp.dev/core/executor";
import { compileRecipe } from "@ownmcp.dev/core/recipe";
import type { CompiledRecipe } from "@ownmcp.dev/format/document";
import { Effect, Option, Result, Schema } from "effect";

const decodeOutcome = Schema.decodeUnknownOption(
  Schema.Struct({
    result: Schema.Struct({
      value: Schema.Struct({ kind: Schema.String, status: Schema.optionalKey(Schema.Number), headers: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)), body: Schema.optionalKey(Schema.String) }),
    }),
  }),
);

const decodeRedirect = Schema.decodeUnknownOption(
  Schema.Struct({ method: Schema.Literal("Network.requestWillBeSent"), params: Schema.Struct({ request: Schema.Struct({ url: Schema.String }), redirectResponse: Schema.Struct({ url: Schema.String, status: Schema.Number }) }) }),
);

const place = "at the check of the sign-in";

const isSignedIn = (probe: ProbeRole, reply: SessionReply) =>
  Effect.match(probe.decode(reply, undefined), {
    onFailure: (failure) => (failure._tag === "Rejected" && failure.error === "SignedOut" ? false : undefined),
    onSuccess: (proof) => (proof._tag === "Anonymous" ? false : (proof.subject ?? "") !== "" || undefined),
  });

export const makeAccountCheck = (recipe: CompiledRecipe, stop: (reason: string) => void, foundNone: () => void) => {
  const probes = Object.entries(Result.getOrThrow(compileRecipe(recipe, { account: "", device: "", generation: 0, subject: undefined })).probes).map(([origin, probe]) => ({ origin, probe, url: probe.request().url }));
  const unfinished = new Set<string>();
  const redirects = new Map<string, SessionReply>();
  const redirectOf = (tab: string) =>
    Effect.gen(function* () {
      for (let look = 0; look < 20 && !redirects.has(tab); look += 1) yield* Effect.sleep("50 millis");
      return redirects.get(tab);
    });
  return {
    sees: (event: Event) => {
      const redirect = decodeRedirect(event);
      if (Option.isNone(redirect)) return;
      const { request, redirectResponse } = redirect.value.params;
      const target = URL.parse(request.url);
      if (target !== null && event.sessionId !== undefined && probes.some(({ origin, url }) => new URL(url, origin).href === redirectResponse.url)) redirects.set(event.sessionId, { status: redirectResponse.status, headers: {}, body: "", redirect: `${target.origin}${target.pathname}` });
    },
    loads: (page: string) => {
      const { origin } = new URL(page);
      if (unfinished.has(origin)) stop(`the site gave no answer ${place}`);
      unfinished.add(origin);
    },
    asked: <A>(tab: string, expression: string, asking: Effect.Effect<A, BrowserFailure>) => {
      const found = probes.find(({ origin, url }) => expression.includes(`"origin":${JSON.stringify(origin)}`) && expression.includes(`"url":${JSON.stringify(url)}`));
      if (found === undefined) return asking;
      const { origin, probe } = found;
      const none = () => stop(`the site gave no answer ${place}`);
      const known = (isIn: boolean) => {
        unfinished.delete(origin);
        if (!isIn) foundNone();
      };
      const judged = (answer: A) =>
        Effect.gen(function* () {
          const outcome = decodeOutcome(answer);
          if (Option.isNone(outcome)) return;
          const { kind, status, headers = {}, body = "" } = outcome.value.result.value;
          if (kind === "cookie") return known(false);
          if (kind === "header" || kind === "originDenied") return;
          const reply = kind === "reply" && status !== undefined ? { status, headers, body } : kind === "redirected" ? yield* redirectOf(tab) : undefined;
          if (reply === undefined) return none();
          const isIn = yield* isSignedIn(probe, reply);
          if (isIn !== undefined) return known(isIn);
          stop(`the site answered ${reply.status} ${place}`);
        });
      const asks = Effect.andThen(Effect.sync(() => redirects.delete(tab)), asking);
      const answered = Effect.uninterruptibleMask((restore) => Effect.tap(restore(asks), judged));
      return Effect.tapError(answered, ({ _tag }) => Effect.sync(() => (_tag === "NoAnswer" ? none() : undefined)));
    },
  };
};
