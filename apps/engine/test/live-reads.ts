import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { BunServices } from "@effect/platform-bun";
import { PipeEnded } from "@ownmcp.dev/browser/errors";
import type { Event, Generation } from "@ownmcp.dev/browser/supervisor";
import { AccountPaused, type Executor, type SessionReply, SessionUnavailable } from "@ownmcp.dev/core/executor";
import { checkRecipe } from "@ownmcp.dev/core/recipe-check";
import type { CompiledRecipe } from "@ownmcp.dev/format/document";
import { summarizeTool } from "@ownmcp.dev/format/summary";
import { Credentials, layerFor } from "@ownmcp.dev/mirror/credential";
import { Duration, Effect, Layer, Option, PubSub, Result, Schema, type Scope } from "effect";
import { AccountLease } from "../src/dispatch.ts";
import { dataDirectory, type Endpoint } from "../src/endpoint.ts";
import type { Instrument } from "../src/lease.ts";
import { refusalLine } from "../src/recipes.ts";
import { chromeBrowser, type ConnectEngine, connectEngineAt, type ConnectOptions } from "./connect-engine.ts";
import { makeAccountCheck } from "./live-check.ts";
import { keysToRemove, noteSignIn, openFolder, ownKeys, partsIn, Refused, removeFolder, signedInAt } from "./live-folder.ts";
import { actionOver, callAction } from "./platform-engine.ts";

type Json = Schema.Json;

type Print = (line: string) => void;

const readsAtMost = 10;

const noAccountAtMost = 3;

const neverExpected = [401, 403, 429, 999];

const Earlier = Schema.Struct({ read: Schema.Int, at: Schema.NonEmptyArray(Schema.Union([Schema.String, Schema.Int])) });

const Reads = Schema.fromJsonString(
  Schema.NonEmptyArray(
    Schema.Struct({
      tool: Schema.String,
      input: Schema.Record(Schema.String, Schema.Json),
      from: Schema.optionalKey(Schema.Record(Schema.String, Earlier)),
      also: Schema.optionalKey(Schema.Array(Schema.Int.check(Schema.isBetween({ minimum: 400, maximum: 999 })))),
      names: Schema.optionalKey(Schema.Array(Schema.String)),
    }),
  ),
);

export type Read = (typeof Reads.Type)[number];

export const readsIn = (recipe: CompiledRecipe, text: string): ReadonlyArray<Read> => {
  const decoded = Schema.decodeUnknownResult(Reads)(text, { onExcessProperty: "error" });
  if (Result.isFailure(decoded)) throw new Refused('The file holds no list of reads such as [{ "tool": "...", "input": {} }].');
  const reads = decoded.success;
  if (reads.length > readsAtMost) throw new Refused(`The file holds ${reads.length} reads. A run sends at most ${readsAtMost}.`);
  for (const [index, { tool, from = {}, also = [] }] of reads.entries()) {
    const summary = summarizeTool(recipe, tool);
    if (Result.isFailure(summary)) throw new Refused(`Read ${index + 1} names no tool of the recipe.`);
    if (summary.success.effect === "write") throw new Refused(`Read ${index + 1} is a write. This program only reads.`);
    if (Object.values(from).some(({ read }) => read < 1 || read > index)) throw new Refused(`Read ${index + 1} takes a value from a read that does not come before it.`);
    const stop = also.find((status) => neverExpected.includes(status));
    if (stop !== undefined) throw new Refused(`Read ${index + 1} expects the status ${stop}. The program always ends there.`);
  }
  return reads;
};

export const pauseAfter = (recipe: CompiledRecipe, tool: string) => {
  const { roles } = Result.getOrThrow(summarizeTool(recipe, tool));
  const waits = Object.entries(recipe.document.limits.routes).map(([route, { perMinute }]) => (60_000 / perMinute) * roles.reduce((sum, role) => sum + (role.route === route ? role.multiplicity : 0), 0));
  return Math.ceil(Math.max(0, ...waits));
};

export const restAfter = (recipe: CompiledRecipe, tool: string, random: () => number = Math.random) => Math.max(pauseAfter(recipe, tool), Math.round(30_000 + random() * 60_000));

const isObject = (value: Json): value is Schema.JsonObject => typeof value === "object" && value !== null && !Array.isArray(value);

export const valueAt = (result: Json | undefined, at: ReadonlyArray<string | number>) =>
  at.reduce<Json | undefined>((held, step) => {
    if (held === undefined) return undefined;
    if (typeof step === "number") return Array.isArray(held) ? held.at(step) : undefined;
    return isObject(held) ? held[step] : undefined;
  }, result);

const namesOf = (value: Json): ReadonlyArray<string> => {
  if (typeof value === "string") return value.startsWith("#/") ? value.slice(2).split("/") : [];
  if (isObject(value)) return Object.entries(value).flatMap(([name, inner]) => [name, ...namesOf(inner)]);
  return Array.isArray(value) ? value.flatMap(namesOf) : [];
};

export const namesIn = ({ document }: CompiledRecipe, more: ReadonlyArray<string> = []) =>
  new Set([...namesOf(Schema.decodeUnknownSync(Schema.Json)(JSON.parse(JSON.stringify([document.auth, document.operations])))), ...more]);

const typeOf = (value: Json) => (value === null ? "null" : Array.isArray(value) ? "array" : typeof value);

const placesIn = (value: Json, names: ReadonlySet<string>, at = ""): ReadonlyArray<readonly [Json, string]> => {
  const here = [value, at === "" ? "." : at] as const;
  if (Array.isArray(value)) return [here, ...value.flatMap((item) => placesIn(item, names, `${at}[]`))];
  if (isObject(value)) return [here, ...Object.entries(value).flatMap(([name, inner]) => placesIn(inner, names, `${at}.${names.has(name) ? name : "<key>"}`))];
  return [here];
};

export const shapeOf = (value: Json, names: ReadonlySet<string>, seen: ReadonlyMap<string, string> = new Map()): ReadonlyArray<string> => {
  const counts = new Map<string, number>();
  for (const [held, at] of placesIn(value, names)) {
    const before = typeof held === "string" ? seen.get(held) : undefined;
    const line = `${at} ${typeOf(held)}${before === undefined ? "" : ` (${before})`}`;
    counts.set(line, (counts.get(line) ?? 0) + 1);
  }
  return [...counts].map(([line, count]) => `${line} ${count}`);
};

const contentType = (reply: SessionReply) => /^[a-z]+\/[a-z0-9.+-]+/u.exec(reply.headers["content-type"] ?? "")?.[0] ?? "no content type";

const bodyShape = ({ body }: SessionReply, names: ReadonlySet<string>) => {
  try {
    return shapeOf(JSON.parse(body), names);
  } catch {
    return ["no JSON"];
  }
};

const failedLoad = `(document.querySelector(".error-code")?.textContent ?? "").replace("ERR_CACHE_MISS", "") || 0`;

const pageState = `[/^https?:$/u.test(location.protocol), document.readyState === "complete", location.protocol === "chrome-error:" ? ${failedLoad} : performance.getEntriesByType("navigation")[0]?.responseStatus ?? 0]`;

const decodeVisited = Schema.decodeUnknownOption(Schema.Struct({ currentIndex: Schema.Number, entries: Schema.Array(Schema.Struct({ url: Schema.String })) }));

const PageState = Schema.Struct({ result: Schema.Struct({ value: Schema.Tuple([Schema.Boolean, Schema.Boolean, Schema.Union([Schema.Number, Schema.String])]) }) });

const Created = Schema.Struct({ targetId: Schema.String });

const Attached = Schema.Struct({ sessionId: Schema.String });

const World = Schema.Struct({ executionContextId: Schema.Number });

const decodeOpened = Schema.decodeUnknownOption(Schema.Struct({ method: Schema.Literal("Target.targetCreated"), params: Schema.Struct({ targetInfo: Schema.Struct({ targetId: Schema.String, type: Schema.Literal("page"), subtype: Schema.optionalKey(Schema.Never) }) }) }));

const decodeFailed = Schema.decodeUnknownOption(
  Schema.Struct({ method: Schema.Literal("Log.entryAdded"), params: Schema.Struct({ entry: Schema.Struct({ source: Schema.Literal("network"), text: Schema.String, networkRequestId: Schema.String }) }) }),
);

const refusedPage = (event: Event) => {
  const failed = decodeFailed(event);
  if (Option.isNone(failed)) return undefined;
  const { text, networkRequestId } = failed.value.params.entry;
  return /^[0-9A-F]{32}$/u.test(networkRequestId) ? Number(/ status of (\d{3}) /u.exec(text)?.[1]) : undefined;
};

const lookWithin = Duration.seconds(1);

const emptyPage = "javascript:void(0)";

const runsNoScript: ReadonlySet<string> = new Set([
  "Browser.getVersion",
  "Browser.setDownloadBehavior",
  "Emulation.setDeviceMetricsOverride",
  "Emulation.setFocusEmulationEnabled",
  "Emulation.setVisibleSize",
  "Extensions.loadUnpacked",
  "Log.enable",
  "Network.enable",
  "Network.getCookies",
  "Page.createIsolatedWorld",
  "Page.getFrameTree",
  "Page.getNavigationHistory",
  "Target.activateTarget",
  "Target.attachToTarget",
  "Target.closeTarget",
  "Target.getTargetInfo",
  "Target.getTargets",
  "Target.setDiscoverTargets",
]);

const isGood = (status: number | string) => typeof status === "number" && status >= 200 && status <= 299;

export const makeWatch = (recipe: CompiledRecipe, print: Print, opensWithin = 60_000) => {
  let stopped: string | undefined;
  let also: ReadonlyArray<number> = [];
  let names: ReadonlySet<string> = new Set();
  let replies = 0;
  let begun = 0;
  let met = false;
  let isSigningIn = true;
  let noAccount = 0;
  let ending = Promise.withResolvers<void>();
  const stop = (reason: string) => {
    stopped ??= reason;
    ending.resolve();
  };
  const foundNone = () => {
    if ((noAccount += 1) === noAccountAtMost) stop(`${noAccountAtMost} checks of the sign-in found no account`);
  };
  const refuse = (status: number | string | undefined) => {
    if (typeof status === "string") return stop(`a page of the site did not load (${status})`);
    if (status !== undefined && neverExpected.includes(status)) stop(`the page of the site answered ${status}`);
  };
  const heard = (reply: SessionReply) => {
    replies += 1;
    print(`  reply ${replies}: ${reply.status} ${contentType(reply)} ${Buffer.byteLength(reply.body)} bytes after ${Math.round(performance.now() - begun)} ms`);
    for (const line of bodyShape(reply, names)) print(`    ${line}`);
    if (isGood(reply.status)) return;
    if (also.includes(reply.status)) met = true;
    else stop(`the site answered ${reply.status}`);
  };
  const unwatched = Effect.sync(() => stop("the program cannot watch a page of the site"));
  const followed = (chrome: Generation, scope: Scope.Scope, targetId: string, url: string) =>
    Effect.gen(function* () {
      const { sessionId } = yield* Effect.flatMap(chrome.call("Target.attachToTarget", { targetId, flatten: true }), Schema.decodeUnknownEffect(Attached));
      yield* chrome.call("Log.enable", {}, sessionId);
      const isOpen = Effect.match(chrome.call("Target.getTargetInfo", { targetId }, undefined, lookWithin), { onFailure: ({ _tag }) => _tag === "NoAnswer", onSuccess: () => true });
      const look = Effect.gen(function* () {
        const { executionContextId: contextId } = yield* Effect.flatMap(chrome.call("Page.createIsolatedWorld", { frameId: targetId, worldName: "ownmcp-live" }, sessionId, lookWithin), Schema.decodeUnknownEffect(World));
        const { result } = yield* Effect.flatMap(chrome.call("Runtime.evaluate", { expression: pageState, contextId, returnByValue: true }, sessionId, lookWithin), Schema.decodeUnknownEffect(PageState));
        return result.value[2];
      });
      const looks = Effect.gen(function* () {
        for (let [from, misses, isSeen] = [performance.now(), 0, false]; stopped === undefined; ) {
          if (performance.now() - from > opensWithin) return stop("a page of the site did not open in time");
          const status = yield* Effect.result(look);
          if (Result.isSuccess(status)) {
            misses = 0;
            isSeen ||= status.success !== 0;
            if (isSeen) from = performance.now();
            refuse(status.success);
          } else if (!(yield* isOpen)) {
            if (!isSeen) stop("a page of the site closed before the program saw it");
            return;
          } else if (status.failure._tag !== "NoAnswer" && (misses += 1) > 20) {
            return yield* unwatched;
          }
          yield* Effect.sleep("100 millis");
        }
      });
      yield* Effect.forkIn(Effect.ignore(chrome.call("Page.navigate", { url }, sessionId)), scope);
      yield* Effect.forkIn(looks, scope);
    }).pipe(Effect.catch(() => unwatched));
  const instrument: Instrument = (_, chrome) =>
    Effect.gen(function* () {
      const scope = yield* Effect.scope;
      const events = yield* chrome.events;
      const check = makeAccountCheck(recipe, stop, foundNone);
      const [made, opened] = [new Set<string>(), new Set<string>()];
      let [making, isWatching] = [0, false];
      const judge = () => {
        if (making === 0 && [...opened].some((targetId) => !made.has(targetId))) stop("the site opened a window of its own, and this program watches only one");
      };
      const listening = Effect.forever(
        Effect.map(PubSub.take(events), (event) => {
          refuse(refusedPage(event));
          if (isSigningIn) check.sees(event);
          const page = decodeOpened(event);
          if (!isWatching || Option.isNone(page)) return;
          opened.add(page.value.params.targetInfo.targetId);
          judge();
        }),
      );
      yield* Effect.forkScoped(Effect.catchDefect(listening, () => unwatched));
      const starts = Effect.sync(() => {
        making += 1;
      });
      const ends = Effect.sync(() => {
        making -= 1;
        judge();
      });
      return {
        ...chrome,
        call: (method, params = {}, sessionId, within) => {
          const passed = chrome.call(method, params, sessionId, within);
          if (method === "Page.getNavigationHistory" && isSigningIn) {
            const late = () => stop("a page of the site did not open in time");
            const visited = (reply: unknown) => {
              const at = Option.flatMapNullishOr(decodeVisited(reply), ({ currentIndex, entries }) => URL.parse(entries[currentIndex]?.url ?? ""));
              if (!Option.exists(at, ({ protocol, origin }) => protocol === "chrome:" || (protocol.startsWith("http") && !recipe.origins.has(origin)))) late();
            };
            return Effect.tapError(Effect.tap(passed, (reply) => Effect.sync(() => visited(reply))), () => Effect.sync(late));
          }
          if (runsNoScript.has(method)) return passed;
          const open = Effect.suspend(() => (stopped === undefined ? Effect.void : Effect.fail(new PipeEnded({ detail: "the run has ended" }))));
          if (method === "Target.createTarget") {
            const url = "url" in params && String(params.url).startsWith("http") ? String(params.url) : undefined;
            const created = url === undefined ? passed : chrome.call(method, { ...params, url: emptyPage }, sessionId, within);
            const known = Effect.tap(created, (reply) =>
              Option.match(Schema.decodeUnknownOption(Created)(reply), {
                onNone: () => unwatched,
                onSome: ({ targetId }) => {
                  made.add(targetId);
                  isWatching ||= url !== undefined;
                  return url === undefined ? Effect.void : followed(chrome, scope, targetId, url);
                },
              }),
            );
            return Effect.andThen(open, Effect.acquireUseRelease(starts, () => known, () => ends));
          }
          if (method === "Page.navigate") {
            const loads = Effect.sync(() => (isSigningIn && isWatching && "url" in params ? check.loads(String(params.url)) : undefined));
            return Effect.andThen(Effect.catch(chrome.call("Log.enable", {}, sessionId), () => unwatched), Effect.andThen(loads, Effect.andThen(open, passed)));
          }
          if (method !== "Runtime.evaluate") return Effect.andThen(Effect.sync(() => stop(`the engine sent Chrome the command ${method}, which this program does not know`)), open);
          const page = Effect.map(chrome.call(method, { ...params, expression: pageState, returnByValue: true }, sessionId), Schema.decodeUnknownOption(PageState));
          const checked = Effect.map(page, (answer) => {
            const [onSite, complete, status] = Option.match(answer, { onNone: () => [true, true, 0] as const, onSome: ({ result }) => result.value });
            refuse(status);
            const loading = !("contextId" in params) && (!onSite || (status === 0 && !complete));
            if (!loading && !isGood(status)) stop(`the page of the site answered ${status === 0 ? "without a status" : status}`);
          });
          const asked = isSigningIn && "expression" in params ? check.asked(sessionId ?? "", String(params.expression), passed) : passed;
          return Effect.andThen(open, Effect.andThen(checked, Effect.andThen(open, asked)));
        },
      };
    });
  const over = (account: string, executor: Executor): Executor => {
    const paused = Effect.fail(new AccountPaused({ account }));
    const open = Effect.suspend(() => (stopped === undefined ? Effect.void : paused));
    return {
      prepare: () => paused,
      write: () => paused,
      read: (request) =>
        Effect.andThen(
          open,
          executor.read({
            ...request,
            unpaused: Effect.andThen(open, request.unpaused ?? Effect.void),
            heard: (reply) => Effect.andThen(Effect.sync(() => heard(reply)), request.heard?.(reply) ?? Effect.void),
          }),
        ).pipe(Effect.tapError((failure) => Effect.sync(() => stop(`the read ended with ${failure._tag === "ProofFailed" ? failure.failure._tag : failure._tag}`)))),
    };
  };
  const lease = Layer.effect(AccountLease)(
    Effect.map(AccountLease, (inner) => {
      const guarded = <A, E extends { readonly _tag: string }, R>(account: string, work: Effect.Effect<A, E, R>) =>
        Effect.andThen(
          Effect.suspend(() => (stopped === undefined ? Effect.void : Effect.fail(new SessionUnavailable({ account })))),
          Effect.tapError(work, ({ _tag }) => Effect.sync(() => stop(`the page of the site did not open: ${_tag}`))),
        );
      return AccountLease.of({
        ...inner,
        identify: (account, pause) => guarded(account, inner.identify(account, pause)),
        leaseOf: (account) => ({ acquire: (origin, check) => Effect.map(guarded(account, inner.leaseOf(account).acquire(origin, check)), (executor) => over(account, executor)) }),
      });
    }),
  );
  return {
    lease,
    instrument,
    over,
    stop,
    stopped: () => stopped,
    ended: () => ending.promise,
    met: () => met,
    begin: (expected: ReadonlyArray<number>, known: ReadonlySet<string>) => {
      isSigningIn = false;
      also = expected;
      names = known;
      replies = 0;
      begun = performance.now();
      met = false;
    },
    reset: () => {
      stopped = undefined;
      ending = Promise.withResolvers<void>();
    },
  };
};

export type Watch = ReturnType<typeof makeWatch>;

type Run = { readonly recipe: CompiledRecipe; readonly reads: ReadonlyArray<Read>; readonly target: Endpoint; readonly account: string; readonly watch: Watch; readonly print: Print; readonly wait?: (ms: number) => Promise<unknown> };

export const liveReads = async ({ recipe, reads, target, account, watch, print, wait = Bun.sleep }: Run) => {
  const results: Array<Json | undefined> = [];
  const seen = new Map<string, string>();
  for (const [index, { tool, input, from = {}, also = [], names }] of reads.entries()) {
    const known = namesIn(recipe, names);
    const previous = reads[index - 1];
    if (previous !== undefined) await Promise.race([wait(restAfter(recipe, previous.tool)), watch.ended()]);
    print(`read ${index + 1} of ${reads.length}: ${tool}`);
    watch.begin(also, known);
    const taken = Object.entries(from).map(([field, { read, at }]) => ({ field, read, value: valueAt(results[read - 1], at) }));
    const absent = taken.find(({ value }) => value === undefined);
    if (absent === undefined) {
      const answer = await actionOver(target, "tool call", { tool, account, input: { ...input, ...Object.fromEntries(taken.map(({ field, value }) => [field, value])) }, fresh: true });
      if (Result.isSuccess(answer)) {
        const { result } = Schema.decodeUnknownSync(Schema.Struct({ result: Schema.Json }))(answer.success);
        results[index] = result;
        print("  answer: a result");
        for (const line of shapeOf(result, known, seen)) print(`    ${line}`);
        for (const [held, at] of placesIn(result, known)) if (typeof held === "string" && !seen.has(held)) seen.set(held, `read ${index + 1} ${at}`);
      } else {
        print(`  answer: ${answer.failure._tag}`);
        if (!watch.met()) watch.stop(`the tool answered ${answer.failure._tag}`);
      }
    } else {
      watch.stop(`read ${absent.read} gave no value for it`);
    }
    const reason = watch.stopped();
    if (reason !== undefined) {
      print(`Stopped in read ${index + 1} of ${reads.length}: ${reason}. No further request was sent.`);
      return false;
    }
  }
  print(`All ${reads.length} reads are done.`);
  return true;
};

export type Seams = { readonly keyring: Credentials["Service"]; readonly app: string; readonly print: Print; readonly browser?: (root: string, instrument: Instrument) => ReturnType<typeof chromeBrowser>; readonly clock?: ConnectOptions["clock"]; readonly wait?: Run["wait"] };

export const reasonOf = (error: unknown) => {
  const tag: unknown = typeof error === "object" && error !== null ? Reflect.get(error, "_tag") : undefined;
  return typeof tag === "string" && /^\w{1,40}$/u.test(tag) ? tag : error instanceof Error ? error.name : typeof error;
};

const quoted = (word: string) => `'${word.replaceAll("'", `'\\''`)}'`;

export const openEngine = async (recipe: CompiledRecipe, given: string, { keyring, app, print, browser = chromeBrowser, clock }: Seams) => {
  const folder = openFolder(given, app);
  const watch = makeWatch(recipe, print);
  const endpointIn = mkdtempSync(path.join(process.platform === "win32" ? tmpdir() : "/tmp", "ownmcp-live-socket-"));
  const engine = await connectEngineAt(folder, { lease: watch.lease.pipe(Layer.provide(browser(folder, watch.instrument).lease)) }, {
    chromes: "installed",
    endpointIn,
    recipes: new Map([[recipe.document.id, recipe]]),
    fixture: { credentials: ownKeys(folder, keyring) },
    ...(clock === undefined ? {} : { clock }),
  }).catch((error: unknown) => {
    rmSync(endpointIn, { recursive: true, force: true });
    throw new Refused(`The engine does not start on the folder: ${reasonOf(error)}. Another run may use it.`);
  });
  const stop = async () => {
    await engine.stop();
    rmSync(endpointIn, { recursive: true, force: true });
    writeFileSync(path.join(folder, "engine.log"), `${engine.logs.join("\n")}\n`, { mode: 0o600 });
  };
  return { folder, watch, engine, stop };
};

export type LiveEngine = Awaited<ReturnType<typeof openEngine>>;

const phaseOf = (reply: Awaited<ReturnType<ConnectEngine["follow"]>> | undefined) => (reply !== undefined && "state" in reply && (reply.state === "opening" || reply.state === "waiting" || reply.state === "checking") ? reply.state : undefined);

export const accountIn = async ({ engine, folder, watch }: LiveEngine, integration: string, print: Print) => {
  const held = (await engine.list()).accounts.find((account) => account.integration === integration && account.state === "active");
  if (held !== undefined) return held.selector;
  const attempt = await engine.start({ integration });
  const next = (phase?: Parameters<typeof engine.follow>[1]) => {
    const followed = engine.follow(attempt, phase);
    followed.catch(() => undefined);
    return Promise.race([followed, watch.ended().then(() => undefined)]);
  };
  let reply = await next();
  let asked = false;
  for (let phase = phaseOf(reply); phase !== undefined; phase = phaseOf(reply)) {
    if (phase === "waiting" && !asked) print("Sign in in the open window. It closes by itself. Close it if it stays open after the sign-in.");
    asked ||= phase === "waiting";
    reply = await next(phase);
  }
  if (reply === undefined || watch.stopped() !== undefined) throw new Refused(`The sign-in ended without an account: ${watch.stopped()}.`);
  if (!("state" in reply) || reply.state !== "connected" || reply.account === undefined) throw new Refused(`The sign-in ended without an account: ${"state" in reply ? reply.state : reply.error}.`);
  noteSignIn(folder);
  return reply.account;
};

export const run = async (recipe: CompiledRecipe, given: string, reads: ReadonlyArray<Read>, directory: string, seams: Seams) => {
  const { print, wait } = seams;
  const live = await openEngine(recipe, given, seams);
  try {
    const account = await accountIn(live, recipe.document.id, print);
    return await liveReads({ recipe, reads, target: live.engine.target, account, watch: live.watch, print, ...(wait === undefined ? {} : { wait }) });
  } finally {
    await live.stop();
    print(`The sign-in${signedInAt(live.folder) === undefined ? "" : ` of ${signedInAt(live.folder)}`} and the stored replies stay in ${live.folder}.`);
    print(`Delete both with: bun run live:reads --forget ${quoted(path.resolve(directory))} ${quoted(live.folder)}`);
  }
};

export const forget = async (recipe: CompiledRecipe, given: string, seams: Seams) => {
  keysToRemove(openFolder(given, seams.app));
  const live = await openEngine(recipe, given, seams);
  try {
    for (const { selector: account, state } of (await live.engine.list()).accounts) {
      if (state !== "disconnected") await callAction(live.engine.target, "account disconnect", { account });
      await callAction(live.engine.target, "account delete-data", { account, classes: ["browser", "mirror"] });
    }
    for (const deadline = Date.now() + 30_000; partsIn(live.folder).length > 0 && Date.now() < deadline; ) await Bun.sleep(200);
  } finally {
    await live.stop();
  }
  await removeFolder(live.folder, seams.keyring);
  seams.print("The sign-in, the stored replies and their keys are deleted.");
};

const recipeIn = (directory: string) => {
  const checked = checkRecipe({ recipe: new Uint8Array(readFileSync(path.join(directory, "recipe.json"))), logo: new Uint8Array(readFileSync(path.join(directory, "icon.svg"))) });
  if (Result.isFailure(checked)) throw new Refused(checked.failure.map(refusalLine).join("\n"));
  return checked.success;
};

const usage = "usage: bun run live:reads <recipe directory> <folder> <reads.json>\n       bun run live:reads --forget <recipe directory> <folder>";

const started = async (args: ReadonlyArray<string>) => {
  if (process.env["CI"] !== undefined) throw new Refused("This program sends requests in the name of a person. It never runs in CI.");
  const forgets = args[0] === "--forget";
  const [directory, folder, file] = forgets ? args.slice(1) : args;
  if (directory === undefined || folder === undefined || (file === undefined) !== forgets) throw new Refused(usage);
  const recipe = recipeIn(directory);
  const seams: Seams = {
    keyring: await Effect.runPromise(Effect.provide(Effect.map(Credentials, (held) => held), layerFor())),
    app: await Effect.runPromise(dataDirectory),
    print: (line) => console.log(line),
  };
  if (file === undefined) return forget(recipe, folder, seams).then(() => true);
  return run(recipe, folder, readsIn(recipe, readFileSync(file, "utf8")), directory, seams);
};

if (import.meta.main) {
  const done = await started(process.argv.slice(2)).catch((error: unknown) => {
    console.error(error instanceof Refused ? error.message : `The program failed: ${reasonOf(error)}.`);
    return false;
  });
  process.exit(done ? 0 : 1);
}
