import { afterAll } from "bun:test";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { BunServices } from "@effect/platform-bun";
import { type ProbeRole, type SessionReply, type SessionRequest, UpstreamChanged } from "@ownmcp.dev/core/executor";
import { compileRecipe } from "../../core/recipe.ts";
import { validateRecipe } from "../../format/document.ts";
import { accountHeader, FixtureSite, layerWith, type SiteOptions } from "@ownmcp.dev/fixture-site";
import { Clock, Duration, Effect, Exit, Layer, Option, PubSub, Result, Schedule, Schema, type Scope } from "effect";
import { NoAnswer } from "../errors.ts";
import { type Binding, bindAppChrome } from "../executor.ts";
import { locate } from "../locator.ts";
import { legacyLayout } from "../profile.ts";
import { type Generation, generation } from "../supervisor.ts";

export const account = "account-a";

const recipeText = readFileSync(new URL("../../../fixtures/site/recipe/recipe.json", import.meta.url), "utf8");

const openText = readFileSync(new URL("../../../fixtures/site/open/recipe.json", import.meta.url), "utf8");

export type Recipe = { readonly auth: object; readonly [field: string]: unknown };

export type Origins = { readonly origin: string; readonly transport: string };

const declared: Origins = { origin: "http://127.0.0.1:8787", transport: "http://127.0.0.1:8788" };

export const probeAt = (origin: string, change: (recipe: Recipe) => Recipe = (recipe) => recipe, origins: Origins = { ...declared, origin }): ProbeRole => {
  const rebased: Recipe = JSON.parse(recipeText.replaceAll(declared.origin, origins.origin).replaceAll(declared.transport, origins.transport));
  const document = Result.getOrThrow(validateRecipe(new TextEncoder().encode(JSON.stringify(change(rebased)))));
  const probe = Result.getOrThrow(compileRecipe(document, { account, device: "", generation: 0, subject: "a" })).probes[origin];
  if (probe === undefined) throw new Error(`The fixture recipe declares no probe for ${origin}.`);
  return probe;
};

export const openProbeAt = (origin: string, change: (recipe: Recipe) => Recipe = (recipe) => recipe): ProbeRole => {
  const rebased: Recipe = JSON.parse(openText.replaceAll(declared.origin, origin));
  const document = Result.getOrThrow(validateRecipe(new TextEncoder().encode(JSON.stringify(change(rebased)))));
  const probe = Result.getOrThrow(compileRecipe(document, { account, device: "", generation: 0, subject: undefined })).probes[origin];
  if (probe === undefined) throw new Error(`The open fixture recipe declares no probe for ${origin}.`);
  return probe;
};

export const probeOn = (origin: string, path: string, change?: (recipe: Recipe) => Recipe): ProbeRole => {
  const probe = probeAt(origin, change);
  return { ...probe, request: () => ({ ...probe.request(), url: `${origin}${path}` }) };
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

const givenChrome = process.env["OWNMCP_TEST_CHROME"];

export const started = (directory: string, inFlight?: number) =>
  Effect.flatMap(givenChrome === undefined ? locate : Effect.succeed({ executable: givenChrome }), ({ executable }) => generation({ executable, layout: legacyLayout(directory), admission: Effect.void, ...(inFlight === undefined ? {} : { inFlight }) }));

export class Stalled extends Schema.TaggedError<Stalled>()("Stalled", {
  step: Schema.String,
  waitedMs: Schema.Number,
  version: Schema.optionalKey(Schema.String),
}) {}

const stalled = (step: string, since: number) => Effect.flatMap(Clock.currentTimeMillis, (now) => Effect.fail(new Stalled({ step, waitedMs: now - since })));

export const named =
  (step: string) =>
  <A, E extends { readonly _tag: string }>(effect: Effect.Effect<A, E | NoAnswer>) =>
    Effect.flatMap(Clock.currentTimeMillis, (since) => Effect.catchTag(effect, "NoAnswer", () => stalled(step, since)));

export const waitFor = <A, E>(step: string, read: Effect.Effect<A, E>, holds: (value: A) => boolean, within: Duration.Duration = Duration.seconds(5)) =>
  Effect.flatMap(Clock.currentTimeMillis, (since) =>
    Effect.gen(function* () {
      for (;;) {
        const value = yield* read;
        if (holds(value)) return value;
        yield* Effect.sleep(Duration.millis(100));
      }
    }).pipe(
      Effect.timeoutOption(within),
      Effect.flatMap(Option.match({ onNone: () => stalled(step, since), onSome: Effect.succeed })),
    ),
  );

export const after = <A, E>(browser: Generation, sessionId: string, trigger: Effect.Effect<A, E>, method: string, matches: (params: unknown) => boolean, within: Duration.Duration) =>
  Effect.scoped(
    Effect.gen(function* () {
      const events = yield* browser.events;
      yield* trigger;
      return yield* Effect.gen(function* () {
        for (;;) {
          const event = yield* PubSub.take(events);
          if (event.sessionId === sessionId && event.method === method && matches(event.params)) return;
        }
      }).pipe(Effect.timeoutOption(within), Effect.flatMap(Option.match({ onNone: () => Effect.fail(new NoAnswer({ method })), onSome: Effect.succeed })));
    }),
  );

const callGraphOf = (report: string) => report.slice(Math.max(0, report.indexOf("Call graph:"))).split("\n").slice(0, 200).join("\n");

const sampleWithin = Duration.minutes(3);

const samples: Array<Promise<string>> = [];

const sampleOf = async (pid: number) => {
  const child = Bun.spawn(["sample", String(pid), "1", "-mayDie", "-file", "/dev/stdout"], { stdout: "pipe", stderr: "ignore", timeout: Duration.toMillis(sampleWithin), killSignal: "SIGKILL" });
  const [report] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  return `sample of Chrome ${pid}:\n${child.signalCode === null ? callGraphOf(report) : `no report within ${Duration.format(sampleWithin)}: ${report}`}`;
};

export const printSamplesAtTheEnd = () =>
  afterAll(async () => {
    for (const sample of samples.splice(0)) console.log(await sample);
  }, Duration.toMillis(sampleWithin) + 10_000);

const versionAnswer = (browser: Generation) => {
  if (process.platform === "darwin") samples.push(sampleOf(browser.pid).catch((error) => `sample of Chrome ${browser.pid} failed to run: ${error}`));
  return Effect.match(browser.call("Browser.getVersion", undefined, undefined, Duration.seconds(2)), {
    onFailure: (failure) => `no answer within 2 s: ${failure._tag}`,
    onSuccess: (version) => `answered: ${JSON.stringify(version)}`,
  });
};

const diagnosed =
  (browser: Generation) =>
  <A, E>(effect: Effect.Effect<A, E | Stalled>) =>
    Effect.catchIf(
      effect,
      (error): error is Stalled => error instanceof Stalled,
      (stalled) =>
        Effect.flatMap(versionAnswer(browser), (version) => Effect.fail(new Stalled({ step: stalled.step, waitedMs: stalled.waitedMs, version }))),
    );

const attachedTo = (browser: Generation, origin: string, targetId: string, prepared: (sessionId: string) => Effect.Effect<void, unknown>) =>
  Effect.gen(function* () {
    const { sessionId } = yield* Effect.flatMap(
      diagnosed(browser)(named(`Target.attachToTarget for ${origin}/`)(browser.call("Target.attachToTarget", { targetId, flatten: true }))),
      Schema.decodeUnknownEffect(Attached),
    );
    yield* Effect.orDie(prepared(sessionId));
    const evaluate = (expression: string) =>
      Effect.map(
        Effect.flatMap(named(`Runtime.evaluate ${expression}`)(browser.call("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, sessionId)), Schema.decodeUnknownEffect(Evaluated)),
        (evaluated) => evaluated.result.value,
      );
    const until = (expression: string) =>
      Effect.asVoid(diagnosed(browser)(waitFor(`until ${expression}`, Effect.catchTag(evaluate(expression), "Refused", () => Effect.succeed(undefined)), (value) => value === true, Duration.seconds(10))));
    yield* until(`document.readyState === "complete" && location.origin === ${JSON.stringify(origin)}`);
    return { targetId, sessionId, evaluate, until };
  });

export const opened = (browser: Generation, origin: string) =>
  Effect.gen(function* () {
    const { targetId } = yield* Effect.flatMap(
      diagnosed(browser)(named(`Target.createTarget for ${origin}/`)(browser.call("Target.createTarget", { url: `${origin}/`, background: true }))),
      Schema.decodeUnknownEffect(Created),
    );
    return yield* attachedTo(browser, origin, targetId, () => Effect.void);
  });

export const hiddenOpened = (browser: Generation, origin: string) =>
  Effect.gen(function* () {
    const created = yield* browser.call("Target.createTarget", { url: "about:blank", background: true, hidden: true }).pipe(
      Effect.retry({ while: (failure) => failure._tag === "Refused", schedule: Schedule.spaced(Duration.millis(25)) }),
      Effect.timeoutOption(Duration.seconds(5)),
      Effect.flatMap(Option.match({ onNone: () => Effect.die(new Error(`Chrome refused a hidden target for ${origin}/ for 5 s.`)), onSome: Schema.decodeUnknownEffect(Created) })),
    );
    return yield* attachedTo(browser, origin, created.targetId, (sessionId) =>
      Effect.gen(function* () {
        yield* browser.call("Emulation.setFocusEmulationEnabled", { enabled: true }, sessionId);
        yield* browser.call("Emulation.setVisibleSize", { width: 1280, height: 720 }, sessionId);
        yield* browser.call("Page.navigate", { url: `${origin}/` }, sessionId);
      }),
    );
  });

const focusedOpened = (browser: Generation, origin: string) =>
  Effect.tap(opened(browser, origin), ({ sessionId }) => Effect.orDie(browser.call("Emulation.setFocusEmulationEnabled", { enabled: true }, sessionId)));

const systemTab = process.platform === "darwin" ? ({ open: hiddenOpened, targetType: "other" } as const) : ({ open: focusedOpened, targetType: "page" } as const);

export const tabOpened = systemTab.open;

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
    return yield* bindAppChrome({ generation: browser, current, target, targetType: "page", account, identity: { _tag: "Subject", subject: "a" }, origin, proof: proof(origin, { origin: site.origin, transport: site.transportOrigin }), ...extra });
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

export const anonymously = (proof: (origin: string) => Binding["proof"] = (origin) => openProbeAt(origin)): Overrides => ({ identity: { _tag: "Anonymous" }, targetType: systemTab.targetType, proof });

export const anonymousAt = (extra: Overrides = anonymously()) =>
  Effect.gen(function* () {
    const site = yield* FixtureSite;
    const browser = yield* started(yield* data);
    const page = yield* tabOpened(browser, site.origin);
    const executor = yield* bound(browser, page.targetId, site.origin, undefined, extra);
    return { site, browser, page, executor };
  });

const TargetCreated = Schema.Struct({ targetInfo: Schema.Struct({ targetId: Schema.String, type: Schema.String }) });

const isTargetCreated = Schema.is(TargetCreated);

export const targetRecord = (browser: Generation) =>
  Effect.gen(function* () {
    const events = yield* browser.events;
    const created: Array<typeof TargetCreated.Type.targetInfo> = [];
    yield* Effect.forkScoped(
      Effect.forever(
        Effect.map(PubSub.take(events), (event) => {
          if (event.method === "Target.targetCreated" && isTargetCreated(event.params)) created.push(event.params.targetInfo);
        }),
      ),
    );
    yield* Effect.orDie(browser.call("Target.setDiscoverTargets", { discover: true, filter: [{}] }));
    return () => [...created];
  });

export const stations = (extra: Partial<SessionRequest> = {}): SessionRequest => ({ account, operation: "stations", method: "GET", url: "/open/stations", ...extra });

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
