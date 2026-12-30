import { cut, decodeValue, newGeneration, protocolVersion, type RequestOutcome, type ToDesktop, type ToExtension } from "@ownmcp.dev/protocol/companion";
import { Effect, Result, type Scope } from "effect";
import { TestClock } from "effect/testing";
import type { Browser, Port, Tab } from "../src/browser.ts";
import { companion } from "../src/companion.ts";
import type { Answered, Asked } from "../src/endpoint.ts";

const emitter = <A extends ReadonlyArray<unknown>>() => {
  const listeners = new Set<(...told: A) => void>();
  return { event: { addListener: (listener: (...told: A) => void) => void listeners.add(listener) }, emit: (...told: A) => [...listeners].forEach((listener) => listener(...told)), count: () => listeners.size };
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

type Page = Tab & { readonly id: number; readonly document: string };

type Tag = ToExtension["tag"];

type Sent<T extends Tag> = Omit<Extract<ToExtension, { readonly tag: T }>, "version" | "direction" | "generation" | "tag">;

export const allTags = ["status", "grantOrigin", "recordStart", "recordFrame", "recordStop"];

const covers = (pattern: string, address: string) => pattern === "https://*/*" || `${new URL(pattern.slice(0, -2)).hostname}` === new URL(address).hostname;

export const makeWorld = () => {
  const patterns = new Set<string>();
  const pages = new Map<number, Page>();
  const natives: Link[] = [];
  const startedAt: number[] = [];
  const documents: Array<Link & { readonly tab: number; readonly asked: Asked[] }> = [];
  const popups: Link[] = [];
  const created: number[] = [];
  const [added, removed] = [emitter<[changed: { origins?: string[] }]>(), emitter<[changed: { origins?: string[] }]>()];
  const [updated, activated, closed] = [emitter<[tab: number, change: object, now: Tab]>(), emitter<[active: { tabId: number }]>(), emitter<[tab: number]>()];
  const [connected, installed, launched, updateAvailable] = [emitter<[port: Port]>(), emitter<[]>(), emitter<[]>(), emitter<[]>()];
  const world = {
    now: () => 0,
    injections: 0,
    prompts: 0,
    reloads: 0,
    hostIsThere: true,
    grantsOnRequest: true,
    onNative: (_native: Link): void => undefined,
    onInjected: (): void | Promise<void> => undefined,
    onCreated: (tab: number): void => load(tab),
    answer: (_asked: Asked, _link: Link): Answered | undefined | Promise<Answered | undefined> => ({ kind: "reply", status: 200, headers: {}, body: "" }),
    senderOf: (page: Page): Port["sender"] => ({ id: extensionId, origin: new URL(page.url ?? "about:blank").origin, url: page.url, tab: { id: page.id }, frameId: 0, documentId: page.document, documentLifecycle: "active" }),
    injectionError: undefined as Error | undefined,
    cached: new Set<string>(),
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
    pages.set(id, { id, url, status: "complete", discarded: false, frozen: false, lastAccessed: id, document: newGeneration(), ...extra });
    return id;
  };
  const closeTab = (id: number) => {
    if (!pages.delete(id)) return;
    for (const document of documents) if (document.tab === id) document.drop();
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
      getAll: async () => ({ origins: [...patterns] }),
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
      remove: async (id) => closeTab(found(id).id),
      onUpdated: updated.event,
      onActivated: activated.event,
      onRemoved: closed.event,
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
    debugger: { getTargets: async () => [...pages.values()].map(({ id, url = "" }) => ({ type: "page", tabId: id, url })) },
  };

  return {
    world,
    browser,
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
    activate: (tabId: number) => activated.emit({ tabId }),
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
        yield* Effect.forkScoped(companion(made.browser));
        yield* flush;
        return yield* use(made);
      }),
    ).pipe(Effect.provide(TestClock.layer())),
  );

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
