import { cut, decodeValue, newGeneration, protocolVersion, type RequestOutcome, type ToDesktop, type ToExtension } from "@ownmcp.dev/protocol/companion";
import { Effect, Fiber, Result, type Scope } from "effect";
import { TestClock } from "effect/testing";
import type { Browser, Port, Tab } from "../src/browser.ts";
import { companion } from "../src/companion.ts";
import type { Answered, Asked } from "../src/endpoint.ts";
import type { Memory } from "../src/memory.ts";

const emitter = <A extends ReadonlyArray<unknown>>() => {
  const listeners = new Set<(...told: A) => void>();
  return { event: { addListener: (listener: (...told: A) => void) => void listeners.add(listener) }, emit: (...told: A) => [...listeners].forEach((listener) => listener(...told)), count: () => listeners.size, clear: () => listeners.clear() };
};

const link = (name: string, sender: Port["sender"], onSent: (message: unknown) => void = () => undefined) => {
  const [arrived, dropped] = [emitter<[message: unknown]>(), emitter<[]>()];
  const sent: unknown[] = [];
  let isOpen = true;
  const port: Port = {
    name,
    sender,
    onMessage: arrived.event,
    onDisconnect: dropped.event,
    disconnect: () => void (isOpen = false),
    postMessage: (message) => {
      if (!isOpen) throw new Error("Attempting to use a disconnected port object");
      const copy: unknown = JSON.parse(JSON.stringify(message));
      sent.push(copy);
      onSent(copy);
    },
  };
  return {
    port,
    sent,
    isOpen: () => isOpen,
    receive: (message: unknown) => {
      if (isOpen) arrived.emit(message);
    },
    drop: () => {
      if (!isOpen) return;
      isOpen = false;
      dropped.emit();
    },
  };
};

type Link = ReturnType<typeof link>;

export const extensionId = "a".repeat(32);

export const popupUrl = `chrome-extension://${extensionId}/popup/popup.html`;

export const site = "https://site.test";

export const mainFrame = "main-frame";

type Page = Tab & { readonly id: number; readonly document: string };

type Tag = ToExtension["tag"];

type Sent<T extends Tag> = Omit<Extract<ToExtension, { readonly tag: T }>, "version" | "direction" | "generation" | "tag">;

export const allTags = ["status", "grantOrigin", "recordStart", "recordFrame", "recordStop"];

const covers = (pattern: string, address: string) => pattern === "https://*/*" || `${new URL(pattern.slice(0, -2)).hostname}` === new URL(address).hostname;

export const makeWorld = () => {
  const signals: Array<() => void> = [];
  const signal = <A extends ReadonlyArray<unknown>>() => {
    const made = emitter<A>();
    signals.push(made.clear);
    return made;
  };
  const patterns = new Set<string>();
  const pages = new Map<number, Page>();
  const natives: Link[] = [];
  const startedAt: number[] = [];
  const documents: Array<Link & { readonly tab: number; readonly asked: Asked[] }> = [];
  const popups: Link[] = [];
  const created: number[] = [];
  const [added, removed] = [signal<[changed: { origins?: string[] }]>(), signal<[changed: { origins?: string[] }]>()];
  const replaced = signal<[added: number, removed: number]>();
  const [updated, activated, closed] = [signal<[tab: number, change: object, now: Tab]>(), signal<[active: { tabId: number }]>(), signal<[tab: number]>()];
  const [connected, installed, launched, updateAvailable] = [signal<[port: Port]>(), signal<[]>(), signal<[]>(), signal<[]>()];
  const world = {
    now: () => 0,
    injections: 0,
    prompts: 0,
    reloads: 0,
    hostIsThere: true,
    grantsOnRequest: true,
    onNative: (_native: Link): void => undefined,
    onInjected: (): void | Promise<void> => undefined,
    onRead: (): void => undefined,
    onCreated: (tab: number): void => load(tab),
    onRemove: (): void | Promise<void> => undefined,
    onRecall: (): void | Promise<void> => undefined,
    answer: (_asked: Asked, _link: Link): Answered | undefined | Promise<Answered | undefined> => ({ kind: "reply", status: 200, headers: {}, body: "" }),
    senderOf: (page: Page): Port["sender"] => ({ id: extensionId, origin: new URL(page.url ?? "about:blank").origin, url: page.url, tab: { id: page.id }, frameId: 0, documentId: page.document, documentLifecycle: "active" }),
    injectionError: undefined as Error | undefined,
    cached: new Set<string>(),
    attachError: undefined as Error | undefined,
    onAttached: (_tab: number): void => undefined,
    bodyOf: (_request: string): unknown => ({ body: "", base64Encoded: false }),
    commandOf: (_method: string): unknown => undefined,
  };
  const attached = new Set<number>();
  const debugged: Array<{ readonly tab: number; readonly method: string }> = [];
  const [event, detached] = [signal<[source: { tabId?: number; sessionId?: string }, method: string, params?: object]>(), signal<[source: { tabId?: number }, reason: string]>()];
  const debuggable = (tab: number) => {
    if (!attached.has(tab)) throw new Error(`Debugger is not attached to the tab with id: ${tab}.`);
  };
  const breakOff = (tab: number, reason: string) => {
    if (attached.delete(tab)) detached.emit({ tabId: tab }, reason);
  };
  const nextId = (() => {
    let id = 0;
    return () => (id += 1);
  })();

  const isVisible = (url: string | undefined) => url !== undefined && url.startsWith("https:") && [...patterns].some((pattern) => covers(pattern, url));
  const seen = (page: Page): Tab => {
    const { document: _, url, ...rest } = page;
    return isVisible(url) ? { ...rest, url } : rest;
  };
  const change = (id: number, changed: Partial<Page>) => {
    const page = pages.get(id);
    if (page === undefined) return;
    const next = { ...page, ...changed };
    pages.set(id, next);
    updated.emit(id, changed, seen(next));
  };
  const load = (id: number, url = pages.get(id)?.pendingUrl) => change(id, { url, pendingUrl: undefined, status: "complete", document: newGeneration() });
  const addTab = (url: string, extra: Partial<Page> = {}) => {
    const id = nextId();
    pages.set(id, { id, url, status: "complete", active: false, discarded: false, frozen: false, lastAccessed: id, document: newGeneration(), ...extra });
    return id;
  };
  const closeTab = (id: number) => {
    if (!pages.delete(id)) return;
    for (const document of documents) if (document.tab === id) document.drop();
    breakOff(id, "target_closed");
    closed.emit(id);
  };
  const found = (id: number) => {
    const page = pages.get(id);
    if (page === undefined) throw new Error(`No tab with id: ${id}.`);
    return page;
  };
  const grant = (origin: string) => {
    patterns.add(`${origin}/*`);
    added.emit({ origins: [`${origin}/*`] });
  };
  const revoke = (origin: string) => {
    patterns.delete(`${origin}/*`);
    removed.emit({ origins: [`${origin}/*`] });
  };

  const browser: Browser = {
    runtime: {
      id: extensionId,
      getURL: (path) => `chrome-extension://${extensionId}/${path}`,
      reload: () => void (world.reloads += 1),
      connect: ({ name }) => {
        const [inside, outside] = [link(name, undefined, (message) => outside.receive(message)), link(name, { id: extensionId, url: popupUrl }, (message) => queueMicrotask(() => inside.receive(message)))];
        connected.emit(outside.port);
        return inside.port;
      },
      connectNative: (host) => {
        const native = link(host, undefined);
        natives.push(native);
        startedAt.push(world.now());
        if (world.hostIsThere) queueMicrotask(() => world.onNative(native));
        else queueMicrotask(native.drop);
        return native.port;
      },
      onConnect: connected.event,
      onInstalled: installed.event,
      onStartup: launched.event,
      onUpdateAvailable: updateAvailable.event,
    },
    permissions: {
      getAll: async () => {
        world.onRead();
        return { origins: [...patterns] };
      },
      request: async ({ origins }) => {
        world.prompts += 1;
        if (world.grantsOnRequest) for (const pattern of origins) grant(pattern.slice(0, -2));
        return true;
      },
      onAdded: added.event,
      onRemoved: removed.event,
    },
    tabs: {
      query: async ({ active }) => [...pages.values()].filter((page) => active !== true || page.id === Math.max(...pages.keys())).map(seen),
      get: async (id) => seen(found(id)),
      create: async ({ url }) => {
        const id = addTab("", { status: "loading", url: undefined, pendingUrl: url });
        created.push(id);
        queueMicrotask(() => world.onCreated(id));
        return seen(found(id));
      },
      remove: async (id) => {
        await world.onRemove();
        closeTab(found(id).id);
      },
      onUpdated: updated.event,
      onActivated: activated.event,
      onRemoved: closed.event,
      onReplaced: replaced.event,
    },
    scripting: {
      executeScript: async ({ target, args: [token] }) => {
        const page = found(target.tabId);
        if (!isVisible(page.url)) throw new Error("Cannot access contents of the page.");
        if (world.injectionError !== undefined) throw world.injectionError;
        const [wanted = page.document] = "documentIds" in target ? target.documentIds : [];
        if (wanted !== page.document && !world.cached.has(wanted)) throw new Error(`No document with id ${wanted}`);
        world.injections += 1;
        await world.onInjected();
        const asked: Asked[] = [];
        const opened: Link = link(token, world.senderOf(page), async (message) => {
          asked.push(message as Asked);
          const answered = await world.answer(message as Asked, opened);
          if (answered !== undefined) opened.receive(answered);
        });
        documents.push({ ...opened, tab: page.id, asked });
        connected.emit(opened.port);
        return [{ documentId: page.document }];
      },
    },
    debugger: {
      getTargets: async () => [...pages.values()].map(({ id, url = "" }) => ({ type: "page", tabId: id, url })),
      attach: async ({ tabId }) => {
        found(tabId);
        if (world.attachError !== undefined) throw world.attachError;
        attached.add(tabId);
        debugged.push({ tab: tabId, method: "attach" });
        world.onAttached(tabId);
      },
      detach: async ({ tabId }) => {
        debuggable(tabId);
        attached.delete(tabId);
        debugged.push({ tab: tabId, method: "detach" });
      },
      sendCommand: async ({ tabId }, method, params) => {
        debuggable(tabId);
        debugged.push({ tab: tabId, method });
        const page = found(tabId);
        const answer = world.commandOf(method);
        if (answer !== undefined) return answer;
        if (method === "Page.getFrameTree") return { frameTree: { frame: { id: mainFrame, url: page.url } } };
        return method === "Network.getResponseBody" ? world.bodyOf(String(params?.["requestId"])) : {};
      },
      onEvent: event.event,
      onDetach: detached.event,
    },
  };

  let kept: ReadonlyArray<number> = [];
  const memory: Memory = { read: async () => {
      await world.onRecall();
      return kept;
    }, write: async (marks) => void (kept = [...marks]) };

  const oneWorker = () => {
    let isAlive = true;
    const never = new Promise<never>(() => undefined);
    return {
      browser: { ...browser, tabs: { ...browser.tabs, remove: (id: number) => (isAlive ? browser.tabs.remove(id) : never) } },
      memory: { ...memory, write: (marks: ReadonlyArray<number>) => (isAlive ? memory.write(marks) : never) },
      end: () => {
        isAlive = false;
        for (const clear of signals) clear();
      },
    };
  };

  return {
    world,
    browser,
    oneWorker,
    restartWorker: (_meanwhile: () => void = () => undefined): Effect.Effect<void> => Effect.void,
    kept: () => kept,
    patterns,
    pages,
    natives,
    startedAt,
    documents,
    created,
    addTab,
    closeTab,
    change,
    load,
    grant,
    revoke,
    activate: (tabId: number) => {
      const page = pages.get(tabId);
      const latest = Math.max(...[...pages.values()].map(({ lastAccessed }) => lastAccessed));
      for (const other of pages.values()) if (other.active) pages.set(other.id, { ...other, active: false });
      if (page !== undefined) pages.set(tabId, { ...page, active: true, lastAccessed: latest + 1 });
      activated.emit({ tabId });
    },
    discard: (id: number) => {
      const [page, next] = [found(id), nextId()];
      for (const document of documents) if (document.tab === id) document.drop();
      pages.delete(id);
      pages.set(next, { ...page, id: next, status: "unloaded", discarded: true });
      replaced.emit(next, id);
      return next;
    },
    navigate: (id: number, url: string) => {
      for (const document of documents) if (document.tab === id) document.drop();
      load(id, url);
    },
    updateArrives: () => updateAvailable.emit(),
    connect: (name: string, sender: Port["sender"]) => {
      const opened = link(name, sender);
      connected.emit(opened.port);
      return opened;
    },
    addedEvent: added.emit,
    removedEvent: removed.emit,
    popups,
    attached,
    debugged,
    cancel: (tab: number) => breakOff(tab, "canceled_by_user"),
    event: (tab: number, method: string, params: object) => event.emit({ tabId: tab }, method, params),
    sentToSite: () => documents.flatMap(({ asked }) => asked).filter(({ send }) => send).length,
  };
};

export type World = ReturnType<typeof makeWorld>;

export const flush = Effect.promise(async () => {
  for (let turn = 0; turn < 20; turn += 1) await new Promise<void>((resolve) => setImmediate(resolve));
});

export const pass = (duration: Parameters<typeof TestClock.adjust>[0]) => Effect.andThen(flush, Effect.andThen(TestClock.adjust(duration), flush));

export const withWorld = <A>(use: (made: World) => Effect.Effect<A, unknown, Scope.Scope>, prepare: (made: World) => void = () => undefined) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const made = makeWorld();
        const clock = yield* TestClock.testClockWith((testClock) => Effect.succeed(testClock));
        made.world.now = () => clock.currentTimeMillisUnsafe();
        prepare(made);
        const scope = yield* Effect.scope;
        const start = Effect.gen(function* () {
          const { browser, memory, end } = made.oneWorker();
          const running = yield* Effect.forkIn(companion(browser, memory), scope);
          made.restartWorker = (meanwhile = () => undefined) => Effect.gen(function* () {
            end();
            yield* Fiber.interrupt(running);
            meanwhile();
            yield* start;
            yield* flush;
          });
        });
        yield* start;
        yield* flush;
        return yield* use(made);
      }),
    ).pipe(Effect.provide(TestClock.layer())),
  );

export const popup = (made: World) => {
  const opened = made.connect("popup", { id: extensionId, url: popupUrl });
  return { say: opened.receive, state: () => opened.sent.at(-1) };
};

const toDesktop = (sent: ReadonlyArray<unknown>) => sent.map((message) => Result.getOrThrow(decodeValue("desktop", message)));

export const desktopOn = (native: Link) => {
  const messages = () => toDesktop(native.sent);
  const generation = () => messages()[0]?.generation ?? "";
  const send = <T extends Tag>(tag: T, fields: Sent<T>) => native.receive({ version: protocolVersion, direction: "toExtension", generation: generation(), tag, ...fields });
  const status = (engine: "ready" | "unavailable", serves: ReadonlyArray<string> = allTags) => send("status", { kind: "note", serves: [...serves], engine });
  const request = (id: number, extra: Partial<Sent<"request">> = {}) =>
    send("request", { kind: "call", id, origin: site, method: "GET", url: "/api", headers: {}, cookieHeaders: {}, ceiling: 1_000, timeLimit: 30_000, send: true, ...extra });
  const outcome = (id: number): RequestOutcome | undefined => messages().flatMap((message) => (message.tag === "request" && message.id === id ? [message.outcome] : []))[0];
  const tagged = <T extends ToDesktop["tag"]>(tag: T) => messages().filter((message): message is Extract<ToDesktop, { readonly tag: T }> => message.tag === tag);
  return { native, messages, generation, send, status, request, outcome, tagged };
};

export const latest = ({ natives }: World) => {
  const native = natives.at(-1);
  if (native === undefined) throw new Error("The extension opened no native port.");
  return desktopOn(native);
};

export const ready = (made: World) =>
  Effect.gen(function* () {
    const desktop = latest(made);
    desktop.status("ready");
    yield* flush;
    return desktop;
  });

export const cutForExtension = (message: ToExtension, limit: number) => Result.getOrThrow(cut(message, limit, 1));
