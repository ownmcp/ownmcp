type Listened<L> = { readonly addListener: (listener: L) => void };

export type Sender = {
  readonly id?: string | undefined;
  readonly url?: string | undefined;
  readonly origin?: string | undefined;
  readonly tab?: { readonly id?: number | undefined } | undefined;
  readonly frameId?: number | undefined;
  readonly documentId?: string | undefined;
  readonly documentLifecycle?: string | undefined;
};

export type Port = {
  readonly name: string;
  readonly sender?: Sender | undefined;
  readonly postMessage: (message: unknown) => void;
  readonly disconnect: () => void;
  readonly onMessage: Listened<(message: unknown) => void>;
  readonly onDisconnect: Listened<() => void>;
};

export type Tab = {
  readonly id?: number | undefined;
  readonly url?: string | undefined;
  readonly pendingUrl?: string | undefined;
  readonly status?: string | undefined;
  readonly active: boolean;
  readonly discarded: boolean;
  readonly frozen: boolean;
  readonly lastAccessed: number;
};

export type Injection = {
  readonly target: { tabId: number; documentIds: string[] } | { tabId: number; frameIds: number[] };
  readonly injectImmediately: true;
  readonly func: (token: string) => void;
  readonly args: [string];
};

type Debuggee = { readonly tabId?: number; readonly sessionId?: string };

type Origins = { readonly origins?: string[] };

export type Browser = {
  readonly runtime: {
    readonly id: string;
    readonly lastError?: { readonly message?: string | undefined } | undefined;
    readonly getURL: (path: string) => string;
    readonly reload: () => void;
    readonly connect: (info: { name: string }) => Port;
    readonly connectNative: (host: string) => Port;
    readonly onConnect: Listened<(port: Port) => void>;
    readonly onInstalled: Listened<() => void>;
    readonly onStartup: Listened<() => void>;
    readonly onUpdateAvailable: Listened<() => void>;
  };
  readonly permissions: {
    readonly getAll: () => Promise<Origins>;
    readonly request: (wanted: { origins: string[] }) => Promise<boolean>;
    readonly onAdded: Listened<(changed: Origins) => void>;
    readonly onRemoved: Listened<(changed: Origins) => void>;
  };
  readonly tabs: {
    readonly query: (wanted: { active?: boolean; currentWindow?: boolean }) => Promise<ReadonlyArray<Tab>>;
    readonly get: (tab: number) => Promise<Tab>;
    readonly create: (wanted: { url: string; active: boolean }) => Promise<Tab>;
    readonly remove: (tab: number) => Promise<void>;
    readonly onUpdated: Listened<(tab: number, change: object, now: Tab) => void>;
    readonly onActivated: Listened<(active: { readonly tabId: number }) => void>;
    readonly onRemoved: Listened<(tab: number) => void>;
    readonly onReplaced: Listened<(added: number, removed: number) => void>;
  };
  readonly scripting: { readonly executeScript: (injection: Injection) => Promise<ReadonlyArray<{ readonly documentId: string }>> };
  readonly debugger: {
    readonly getTargets: () => Promise<ReadonlyArray<{ readonly type: string; readonly tabId?: number; readonly url: string }>>;
    readonly attach: (target: { tabId: number }, version: string) => Promise<void>;
    readonly detach: (target: { tabId: number }) => Promise<void>;
    readonly sendCommand: (target: { tabId: number }, method: string, params?: Record<string, unknown>) => Promise<unknown>;
    readonly onEvent: Listened<(source: Debuggee, method: string, params?: object) => void>;
    readonly onDetach: Listened<(source: Debuggee) => void>;
  };
};

export const isPosted = (port: Port, message: unknown) => {
  try {
    port.postMessage(message);
    return true;
  } catch {
    return false;
  }
};
