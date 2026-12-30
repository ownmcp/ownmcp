import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Effect, Schema, Stream } from "effect";
import { type Place, places } from "../../../../fixtures/site/app-scheme.ts";
import { frameBudget, nulFrame, nulFrames } from "../../framing.ts";
import { launch, type Launched } from "../../launch.ts";
import { processTable } from "../../processes.ts";
import { legacyLayout, profileReleased, writeRecord } from "../../profile.ts";
import { stopBrowser } from "../../supervisor.ts";
import { run } from "../support.ts";
import { chooseInMenu } from "./menu.ts";
import { type Attempt, decide, type Decision, patternsOf, type Way } from "./interception.ts";

export type How = "middle" | "withControl" | "withShift" | "menuTab" | "menuIncognito";

export type Step = { readonly at: string; readonly after?: Decision["act"]; readonly waitsForWord?: true; readonly type?: string; readonly click?: Place; readonly how?: How };

export type Order = {
  readonly directory: string;
  readonly executable: string;
  readonly certificateHash: string;
  readonly allowed: Readonly<Record<string, Readonly<Record<string, true>>>>;
  readonly begin: string;
  readonly steps: ReadonlyArray<Step>;
  readonly attempt: Attempt;
  readonly way: Way;
  readonly holds: boolean;
  readonly losesLastClick: boolean;
  readonly namesRequests: boolean;
  readonly window: { readonly left: number; readonly top: number; readonly width: number; readonly height: number };
};

export type Told =
  | { readonly tells: "started"; readonly version: string }
  | { readonly tells: "acted"; readonly act: Decision["act"]; readonly why: Decision["why"]; readonly path: string }
  | { readonly tells: "took"; readonly address: string }
  | { readonly tells: "requested"; readonly type: string; readonly path: string }
  | { readonly tells: "holds" }
  | { readonly tells: "waits" }
  | { readonly tells: "stepped"; readonly clickedAt: number }
  | { readonly tells: "stuck"; readonly at: string }
  | { readonly tells: "looked"; readonly shown: ReadonlyArray<string>; readonly names: ReadonlyArray<string>; readonly titles: ReadonlyArray<string>; readonly contexts: number; readonly errors: ReadonlyArray<string>; readonly slowestAnswerMs: number }
  | { readonly tells: "ended" };

export type Asked = { readonly asks: "run"; readonly order: Order } | { readonly asks: "look" } | { readonly asks: "goOn" } | { readonly asks: "end" };

const Info = Schema.Struct({ targetId: Schema.String, type: Schema.String, title: Schema.String, url: Schema.String, browserContextId: Schema.optionalKey(Schema.String) });
const Reply = Schema.Struct({ id: Schema.Number, result: Schema.optionalKey(Schema.Unknown), error: Schema.optionalKey(Schema.Struct({ message: Schema.String })) });
const Notice = Schema.Struct({ method: Schema.String, params: Schema.optionalKey(Schema.Unknown), sessionId: Schema.optionalKey(Schema.String) });
const decodeMessage = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Union([Reply, Notice])));
const decodeAttached = Schema.decodeUnknownSync(Schema.Struct({ sessionId: Schema.String, targetInfo: Info, waitingForDebugger: Schema.Boolean }));
const decodeDetached = Schema.decodeUnknownSync(Schema.Struct({ sessionId: Schema.String }));
const decodeNamed = Schema.decodeUnknownSync(Schema.Struct({ targetInfo: Info }));
const decodeRequested = Schema.decodeUnknownSync(Schema.Struct({ type: Schema.optionalKey(Schema.String), request: Schema.Struct({ url: Schema.String }) }));
const decodePaused = Schema.decodeUnknownSync(
  Schema.Struct({
    requestId: Schema.String,
    request: Schema.Struct({ url: Schema.String, headers: Schema.Record(Schema.String, Schema.String) }),
    resourceType: Schema.String,
    responseStatusCode: Schema.optionalKey(Schema.Number),
    responseHeaders: Schema.optionalKey(Schema.Array(Schema.Struct({ name: Schema.String, value: Schema.String }))),
    redirectedRequestId: Schema.optionalKey(Schema.String),
  }),
);
const decodeCreated = Schema.decodeUnknownSync(Schema.Struct({ targetId: Schema.String }));
const decodeSession = Schema.decodeUnknownSync(Schema.Struct({ sessionId: Schema.String }));
const decodeVersion = Schema.decodeUnknownSync(Schema.Struct({ product: Schema.String }));
type Tree = { readonly frame: { readonly id: string }; readonly childFrames?: ReadonlyArray<Tree> };
const Tree: Schema.Codec<Tree> = Schema.Struct({ frame: Schema.Struct({ id: Schema.String }), childFrames: Schema.optionalKey(Schema.Array(Schema.suspend((): Schema.Codec<Tree> => Tree))) });
const decodeTree = Schema.decodeUnknownSync(Schema.Struct({ frameTree: Tree }));
const decodeWorld = Schema.decodeUnknownSync(Schema.Struct({ executionContextId: Schema.Number }));
const decodeEvaluated = Schema.decodeUnknownSync(Schema.Struct({ result: Schema.Struct({ value: Schema.optionalKey(Schema.Unknown) }) }));

export const probePage = "taken by the probe";

const probeBody = Buffer.from(`<!doctype html><title>${probePage}</title><p>You can close this window.</p>`).toString("base64");

const stepWithin = 15_000;

const tell = (told: Told) => process.send?.(told);

const chromeArguments = (profile: string, certificateHash: string) => [
  `--user-data-dir=${profile}`,
  "--profile-directory=Default",
  "--remote-debugging-pipe",
  "--no-first-run",
  "--no-default-browser-check",
  "--no-startup-window",
  "--disable-background-networking",
  "--disable-blink-features=AutomationControlled",
  ...(process.platform === "darwin" ? ["--noerrdialogs"] : []),
  `--ignore-certificate-errors-spki-list=${certificateHash}`,
];

const sessionsOf = (launched: Launched, order: Order, word: Promise<void>) => {
  const { attempt, way } = order;
  const waiting = new Map<number, (reply: typeof Reply.Type) => void>();
  const askedOf = new Map<number, string>();
  const pages = new Map<string, string>();
  const ready = new Map<string, string>();
  const names = new Set<string>();
  const titles = new Set<string>();
  const contexts = new Set<string>();
  const errors = new Set<string>();
  const acts: Array<Decision["act"]> = [];
  let last = 0;
  let signedIn = false;
  let looks = false;
  let slowestAnswerMs = 0;

  const call = (method: string, params: object = {}, sessionId?: string, within = 15_000) =>
    new Promise<unknown>((resolve, reject) => {
      const id = ++last;
      const askedAt = performance.now();
      const end = setTimeout(() => {
        waiting.delete(id);
        askedOf.delete(id);
        if (looks) errors.add(`${method}: no answer within ${within} ms`);
        reject(new Error(`${method}: no answer`));
      }, within);
      if (sessionId !== undefined) askedOf.set(id, sessionId);
      waiting.set(id, ({ result, error }) => {
        clearTimeout(end);
        askedOf.delete(id);
        if (looks) slowestAnswerMs = Math.max(slowestAnswerMs, Math.round(performance.now() - askedAt));
        if (error === undefined) return resolve(result);
        errors.add(`${method}: ${error.message}`);
        reject(new Error(`${method}: ${error.message}`));
      });
      Effect.runSync(Effect.ignore(launched.send(nulFrame({ id, method, params, ...(sessionId === undefined ? {} : { sessionId }) }))));
    });

  const follow = (sessionId?: string) => call("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: way.reach !== "browser", flatten: true }, sessionId);

  const guard = async (sessionId: string) => {
    if (way.reach === "browser") return;
    if (way.fetches) await call("Fetch.enable", { patterns: patternsOf(attempt, way) }, sessionId);
    if (way.fetches || order.namesRequests) await call("Network.enable", {}, sessionId);
    if (way.bypassesServiceWorkers) await call("Network.setBypassServiceWorker", { bypass: true }, sessionId);
  };

  const attached = async (params: unknown) => {
    const { sessionId, targetInfo, waitingForDebugger } = decodeAttached(params);
    const shows = targetInfo.type === "page" || targetInfo.type === "iframe";
    try {
      if (shows) {
        await guard(sessionId);
        if (way.reach === "everySession" || way.reach === "browser") await follow(sessionId);
      }
    } finally {
      if (waitingForDebugger) await call("Runtime.runIfWaitingForDebugger", {}, sessionId);
      if (shows) {
        pages.set(sessionId, targetInfo.type);
        ready.set(targetInfo.targetId, sessionId);
      }
    }
  };

  const answer = async (params: unknown, sessionId: string | undefined) => {
    const paused = decodePaused(params);
    const { requestId, request } = paused;
    if (!way.decides) return call("Fetch.continueRequest", { requestId }, sessionId);
    const decision = decide(attempt, signedIn, way.pageRules, {
      asked: request.url,
      document: paused.resourceType === "Document",
      workerScript: way.refusesWorkers && Object.entries(request.headers).some(([name, value]) => name.toLowerCase() === "service-worker" && value === "script"),
      status: paused.responseStatusCode,
      location: paused.responseHeaders?.find(({ name }) => name.toLowerCase() === "location")?.value,
      redirected: paused.redirectedRequestId !== undefined,
    });
    if (order.holds && decision.act === "takes") return tell({ tells: "holds" });
    if (decision.why === "signedIn") signedIn = true;
    acts.push(decision.act);
    if (decision.why !== "otherHost" && decision.why !== "noDocument") tell({ tells: "acted", act: decision.act, why: decision.why, path: new URL(request.url).pathname });
    if (decision.act === "goesOn") return call("Fetch.continueRequest", { requestId }, sessionId);
    if (decision.act === "fails") return call("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" }, sessionId);
    if (decision.act === "stays") return call("Fetch.fulfillRequest", { requestId, responseCode: 204 }, sessionId);
    await call("Fetch.fulfillRequest", { requestId, responseCode: 200, responseHeaders: [{ name: "content-type", value: "text/html" }], body: probeBody }, sessionId);
    return tell({ tells: "took", address: decision.address });
  };

  const detached = (sessionId: string) => {
    pages.delete(sessionId);
    for (const [id, asked] of askedOf) {
      if (asked !== sessionId) continue;
      waiting.get(id)?.({ id, error: { message: "the session ended before the answer" } });
      waiting.delete(id);
    }
  };

  const named = (params: unknown) => {
    const { targetInfo } = decodeNamed(params);
    names.add(targetInfo.title).add(targetInfo.url);
    titles.add(targetInfo.title);
    if (targetInfo.type === "page" && targetInfo.browserContextId !== undefined) contexts.add(targetInfo.browserContextId);
  };

  const found = async (params: unknown) => {
    const { type, targetId } = decodeNamed(params).targetInfo;
    return type === "page" ? call("Target.attachToTarget", { targetId, flatten: true }) : undefined;
  };

  const heard = async ({ method, params, sessionId }: typeof Notice.Type) => {
    if (method === "Target.attachedToTarget" || method === "Target.targetCreated" || method === "Target.targetInfoChanged") named(params);
    if (method === "Target.targetCreated" && way.reach === "browser") return found(params);
    if (method === "Target.attachedToTarget" && way.reach !== "firstPage") return attached(params);
    if (method === "Target.detachedFromTarget") return detached(decodeDetached(params).sessionId);
    if (method === "Fetch.requestPaused") return answer(params, sessionId);
    if (method !== "Network.requestWillBeSent" || !order.namesRequests) return undefined;
    const { type, request } = decodeRequested(params);
    const { pathname, protocol } = new URL(request.url);
    return protocol === "https:" && pathname === attempt.launchPath ? tell({ tells: "requested", type: type ?? "none", path: pathname }) : undefined;
  };

  const deliver = (frame: Uint8Array) => {
    const message = decodeMessage(new TextDecoder().decode(frame));
    if ("id" in message) {
      waiting.get(message.id)?.(message);
      waiting.delete(message.id);
      return;
    }
    heard(message).catch((error: unknown) => errors.add(error instanceof Error ? error.message : "an unknown failure"));
  };

  const evaluate = async (expression: string, sessionId: string, within: number) =>
    decodeEvaluated(await call("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, sessionId, within)).result.value;

  const showing = async () => {
    const found = await Promise.all([...pages.keys()].map(async (sessionId) => [sessionId, await evaluate(`document.readyState === "complete" ? document.title : ""`, sessionId, looks ? 10_000 : 2_000).catch(() => "")] as const));
    return found.flatMap(([sessionId, title]) => (typeof title === "string" ? [{ sessionId, title }] : []));
  };

  const inside = ({ childFrames = [] }: Tree): ReadonlyArray<string> => childFrames.flatMap((child) => [child.frame.id, ...inside(child)]);

  const titleInside = async (frameId: string, sessionId: string) => {
    const { executionContextId } = decodeWorld(await call("Page.createIsolatedWorld", { frameId, worldName: "probe" }, sessionId, 10_000));
    return String(decodeEvaluated(await call("Runtime.evaluate", { expression: `document.title || "untitled, " + document.readyState + ", " + location.protocol + ", " + document.body?.innerText.length + " characters"`, contextId: executionContextId, returnByValue: true }, sessionId, 10_000)).result.value);
  };

  const framed = async () => {
    const found = await Promise.all(
      [...pages.keys()].map(async (sessionId) => {
        const { frameTree } = decodeTree(await call("Page.getFrameTree", {}, sessionId, 10_000));
        return Promise.all(inside(frameTree).map((frameId) => titleInside(frameId, sessionId).catch(() => "no answer")));
      }),
    );
    return found.flat();
  };

  const open = async () => {
    await call("Target.setDiscoverTargets", { discover: true });
    if (way.reach === "browser" && way.fetches) await call("Fetch.enable", { patterns: patternsOf(attempt, way) });
    if (way.reach !== "firstPage" && way.reach !== "browser") await follow();
    const { targetId } = decodeCreated(await call("Target.createTarget", { url: "about:blank", newWindow: true, ...order.window }));
    if (way.reach === "firstPage") {
      const { sessionId } = decodeSession(await call("Target.attachToTarget", { targetId, flatten: true }));
      await guard(sessionId);
      pages.set(sessionId, "page");
      return sessionId;
    }
    for (let tries = 0; tries < 300; tries++) {
      const sessionId = ready.get(targetId);
      if (sessionId !== undefined) return sessionId;
      await Bun.sleep(50);
    }
    throw new Error("the first page has no session");
  };

  const arrive = async ({ at, after }: Step) => {
    for (const deadline = Date.now() + stepWithin; Date.now() < deadline; await Bun.sleep(100)) {
      if (after !== undefined && !acts.includes(after)) continue;
      const found = (await showing()).find(({ title }) => title === at);
      if (found !== undefined) return found.sessionId;
    }
    return undefined;
  };

  const click = async (place: Place, sessionId: string, how?: How) => {
    const { x, y } = places[place];
    const button = how === "middle" ? "middle" : how === "menuTab" || how === "menuIncognito" ? "right" : "left";
    const modifiers = how === "withShift" ? 8 : how !== "withControl" ? 0 : process.platform === "darwin" ? 4 : 2;
    if (button === "right") await call("Page.bringToFront", {}, sessionId, 3_000).catch(() => undefined);
    await call("Input.dispatchMouseEvent", { type: "mouseMoved", x, y }, sessionId, 3_000).catch(() => undefined);
    for (const type of ["mousePressed", "mouseReleased"]) await call("Input.dispatchMouseEvent", { type, x, y, button, modifiers, clickCount: 1 }, sessionId, 3_000).catch(() => undefined);
    if (how === "menuTab" || how === "menuIncognito") await chooseInMenu(how);
  };

  const walk = async () => {
    let clickedAt = Date.now();
    for (const [index, step] of order.steps.entries()) {
      const sessionId = await arrive(step);
      if (sessionId === undefined) return tell({ tells: "stuck", at: step.at });
      await evaluate("new Promise((drawn) => requestAnimationFrame(() => requestAnimationFrame(() => drawn(true))))", sessionId, 3_000).catch(() => undefined);
      if (step.waitsForWord === true) {
        tell({ tells: "waits" });
        await word;
      }
      if (step.type !== undefined) {
        await click("field", sessionId);
        await call("Input.insertText", { text: step.type }, sessionId, 3_000).catch(() => undefined);
      }
      clickedAt = Date.now();
      const lost = order.losesLastClick && index === order.steps.length - 1;
      if (step.click !== undefined && !lost) await click(step.click, sessionId, step.how);
    }
    return tell({ tells: "stepped", clickedAt });
  };

  return {
    deliver,
    begin: async () => {
      tell({ tells: "started", version: decodeVersion(await call("Browser.getVersion", {}, undefined, 60_000)).product });
      const first = await open();
      call("Page.navigate", { url: order.begin }, first, 60_000).catch(() => undefined);
      await walk();
    },
    look: async () => {
      looks = true;
      const shown = [...(await showing()).map(({ title }) => title), ...(await framed().catch(() => []))];
      tell({ tells: "looked", shown, names: [...names], titles: [...titles], contexts: contexts.size, errors: [...errors], slowestAnswerMs });
    },
  };
};

const drive = (order: Order, look: (looking: () => Promise<void>) => void, word: Promise<void>, ending: Promise<void>) =>
  Effect.gen(function* () {
    const layout = legacyLayout(order.directory);
    const dumps = path.join(layout.root, "crash-dumps");
    yield* Effect.sync(() => {
      mkdirSync(dumps, { recursive: true });
      mkdirSync(path.join(layout.profile, "Default"), { recursive: true });
      const preferences = { protocol_handler: { allowed_origin_protocol_pairs: order.allowed }, ...(order.way.preloads ? {} : { net: { network_prediction_options: 2 } }) };
      writeFileSync(path.join(layout.profile, "Default", "Preferences"), JSON.stringify(preferences));
    });
    const launched = yield* launch(order.executable, layout, chromeArguments(layout.profile, order.certificateHash), { BREAKPAD_DUMP_LOCATION: dumps }, "userDesktop");
    const created = (yield* processTable()).find(({ pid }) => pid === launched.pid)?.created;
    yield* writeRecord(layout, { pid: launched.pid, profile: layout.profile, ...(created === undefined ? {} : { created }) });
    const sessions = sessionsOf(launched, order, word);
    yield* Effect.forkScoped(Effect.ignore(Stream.runForEach(launched.incoming.pipe(nulFrames(frameBudget)), (frame) => Effect.sync(() => sessions.deliver(frame)))));
    look(sessions.look);
    yield* Effect.promise(async () => {
      await sessions.begin();
      await ending;
    });
    yield* stopBrowser(launched, profileReleased(layout));
  });

if (import.meta.main) {
  let looking: () => Promise<void> = async () => undefined;
  const { promise: ending, resolve: end } = Promise.withResolvers<void>();
  const { promise: word, resolve: goOn } = Promise.withResolvers<void>();
  process.on("disconnect", () => end());
  process.on("message", (asked: Asked) => {
    if (asked.asks === "look") void looking();
    if (asked.asks === "goOn") goOn();
    if (asked.asks === "end") end();
    if (asked.asks !== "run") return;
    const { order } = asked;
    void run(Effect.scoped(drive(order, (next) => (looking = next), word, ending))).then(
      () => {
        tell({ tells: "ended" });
        process.disconnect?.();
      },
      (error: unknown) => {
        console.error(error);
        process.exit(1);
      },
    );
  });
}
