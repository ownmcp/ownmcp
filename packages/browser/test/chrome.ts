import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { BunServices } from "@effect/platform-bun";
import { type Role, type SessionReply, type SessionRequest, UpstreamChanged } from "@ownmcp/core/executor";
import { compileRecipe } from "../../core/recipe.ts";
import { validateRecipe } from "../../format/document.ts";
import { accountHeader, FixtureSite, layerWith, type SiteOptions } from "@ownmcp/fixture-site";
import { Duration, Effect, Exit, Layer, Option, Result, Schema, type Scope } from "effect";
import { type Binding, bindAppChrome } from "../executor.ts";
import { locate } from "../locator.ts";
import { layoutIn } from "../profile.ts";
import { type Generation, generation } from "../supervisor.ts";

export const account = "account-a";

const recipeText = readFileSync(new URL("../../../fixtures/site/recipe/recipe.json", import.meta.url), "utf8");

export type Recipe = { readonly auth: object; readonly [field: string]: unknown };

export type Origins = { readonly origin: string; readonly transport: string };

const declared: Origins = { origin: "http://127.0.0.1:8787", transport: "http://127.0.0.1:8788" };

export const probeAt = (origin: string, change: (recipe: Recipe) => Recipe = (recipe) => recipe, origins: Origins = { ...declared, origin }): Role<void, string | undefined> => {
  const rebased: Recipe = JSON.parse(recipeText.replaceAll(declared.origin, origins.origin).replaceAll(declared.transport, origins.transport));
  const document = Result.getOrThrow(validateRecipe(new TextEncoder().encode(JSON.stringify(change(rebased)))));
  const probe = Result.getOrThrow(compileRecipe(document, { account, device: "", generation: 0, subject: "a" })).probes[origin];
  if (probe === undefined) throw new Error(`The fixture recipe declares no probe for ${origin}.`);
  return probe;
};

export const probeOn = (origin: string, path: string): Role<void, string | undefined> => {
  const probe = probeAt(origin);
  return { request: () => ({ ...probe.request(), url: `${origin}${path}` }), decode: probe.decode };
};

export type Overrides = Partial<Omit<Binding, "proof">> & { readonly proof?: (origin: string, origins: Origins) => Binding["proof"] };

const servicesWith = (options: SiteOptions) => Layer.mergeAll(BunServices.layer, layerWith(options));

export const runWith =
  (options: SiteOptions) =>
  <A, E>(effect: Effect.Effect<A, E, Layer.Success<ReturnType<typeof servicesWith>> | Scope.Scope>) =>
    Effect.runPromise(Effect.provide(Effect.scoped(effect), servicesWith(options)));

export const run = runWith({});

const Created = Schema.Struct({ targetId: Schema.String });
const Attached = Schema.Struct({ sessionId: Schema.String });
const Evaluated = Schema.Struct({ result: Schema.Struct({ value: Schema.optionalKey(Schema.Unknown) }) });

export const data = Effect.acquireRelease(
  Effect.promise(() => mkdtemp(path.join(tmpdir(), "ownmcp-executor-"))),
  (directory) => Effect.promise(() => rm(directory, { recursive: true, force: true })),
);

export const started = (directory: string, inFlight?: number) =>
  Effect.flatMap(locate, ({ executable }) => generation({ executable, layout: layoutIn(directory), admission: Effect.void, ...(inFlight === undefined ? {} : { inFlight }) }));

export const opened = (browser: Generation, origin: string) =>
  Effect.gen(function* () {
    const { targetId } = yield* Effect.flatMap(browser.call("Target.createTarget", { url: `${origin}/`, background: true }), Schema.decodeUnknownEffect(Created));
    const { sessionId } = yield* Effect.flatMap(browser.call("Target.attachToTarget", { targetId, flatten: true }), Schema.decodeUnknownEffect(Attached));
    const evaluate = (expression: string) =>
      Effect.map(
        Effect.flatMap(browser.call("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, sessionId), Schema.decodeUnknownEffect(Evaluated)),
        (evaluated) => evaluated.result.value,
      );
    for (let attempt = 0; attempt < 100; attempt++) {
      if ((yield* evaluate(`document.readyState === "complete" && location.origin === ${JSON.stringify(origin)}`)) === true) break;
      yield* Effect.sleep(Duration.millis(100));
    }
    const until = (expression: string) =>
      Effect.gen(function* () {
        for (let attempt = 0; attempt < 100; attempt++) {
          if (Option.getOrUndefined(yield* Effect.option(evaluate(expression))) === true) return true;
          yield* Effect.sleep(Duration.millis(100));
        }
        return false;
      });
    return { targetId, evaluate, until };
  });

export const signIn = (page: Effect.Success<ReturnType<typeof opened>>, who: "a" | "b") =>
  page.evaluate(`fetch("/session", { method: "POST", body: JSON.stringify({ account: "${who}" }) }).then((response) => response.status)`);

export const bound = (
  browser: Generation,
  target: string,
  origin: string,
  current: Effect.Effect<Option.Option<Generation>> = Effect.succeed(Option.some(browser)),
  { proof = (at, origins) => probeAt(at, undefined, origins), ...extra }: Overrides = {},
) =>
  Effect.gen(function* () {
    const site = yield* FixtureSite;
    return yield* bindAppChrome({ generation: browser, current, target, account, subject: "a", origin, proof: proof(origin, { origin: site.origin, transport: site.transportOrigin }), ...extra });
  });

export const signedInAt = (start: string, inFlight?: number, extra: Overrides = {}) =>
  Effect.gen(function* () {
    const site = yield* FixtureSite;
    const browser = yield* started(yield* data, inFlight);
    const page = yield* opened(browser, site.origin);
    yield* signIn(page, "a");
    if (start !== "/") {
      yield* page.evaluate(`location.href = ${JSON.stringify(start)}`);
      yield* page.until(`location.pathname === ${JSON.stringify(start)} && document.readyState === "complete"`);
    }
    const executor = yield* bound(browser, page.targetId, site.origin, undefined, extra);
    return { site, browser, page, executor };
  });

export const signedIn = signedInAt("/");

export const tagOf = <A, E extends { readonly _tag: string }>(exit: Exit.Exit<A, E>) => (Exit.isSuccess(exit) ? "bound" : Exit.findErrorOption(exit).pipe(Option.map((error) => error._tag), Option.getOrUndefined));

export const subjectInReply = { reply: ["account", "id"] } as const;

export const askedForA = {
  headers: { [accountHeader]: "a" },
  subject: { provider: "the site answers only for the account the request names", mismatch: 409 },
} as const satisfies Partial<SessionRequest>;

const writtenForA = {
  headers: { [accountHeader]: "a" },
  subject: { provider: "the site applies a write only for the account the request names", mismatch: 412 },
} as const satisfies Partial<SessionRequest>;

export const get = (operation: string, url: string, extra: Partial<SessionRequest> = {}): SessionRequest => ({ account, operation, method: "GET", url, subject: subjectInReply, ...extra });

export const post = (operation: string, url: string, body: unknown, extra: Partial<SessionRequest> = {}): SessionRequest =>
  get(operation, url, { method: "POST", body: JSON.stringify(body), ...writtenForA, ...extra });

export const composeRead = (conversation: string) => get("compose", `/api/compose?conversation=${conversation}`, { subject: { reply: ["account"] } });

const Composed = Schema.fromJsonString(Schema.Struct({ token: Schema.String }));

export const tokenIn = (reply: SessionReply) =>
  Schema.decodeUnknownEffect(Composed)(reply.body).pipe(
    Effect.map(({ token }) => token),
    Effect.mapError(() => new UpstreamChanged({ operation: "compose" })),
  );

type Outcome = { readonly status: number } | { readonly failure: string; readonly derived?: string };

const failureOf = (error: { readonly _tag: string; readonly derived?: string }): Outcome =>
  error.derived === undefined ? { failure: error._tag } : { failure: error._tag, derived: error.derived };

export const outcome = (effect: Effect.Effect<SessionReply, { readonly _tag: string; readonly derived?: string }>) =>
  Effect.map(Effect.exit(effect), (exit): Outcome =>
    Exit.isSuccess(exit) ? { status: exit.value.status } : Option.getOrElse(Option.map(Exit.findErrorOption(exit), failureOf), () => ({ failure: "defect" })),
  );

export const waitFor = <A>(read: Effect.Effect<A>, holds: (value: A) => boolean) =>
  Effect.gen(function* () {
    let value = yield* read;
    for (let attempt = 0; attempt < 50 && !holds(value); attempt++) {
      yield* Effect.sleep(Duration.millis(100));
      value = yield* read;
    }
    return value;
  });
