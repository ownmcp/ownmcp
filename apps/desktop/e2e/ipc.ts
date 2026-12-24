import { mockIPC } from "@tauri-apps/api/mocks";
import type { AccountConnectState, ConnectPhase, RunningConnect } from "@ownmcp/contracts/connect";
import type { CatalogError } from "@ownmcp/contracts/errors";
import type { AccountState, Grant, Principal } from "@ownmcp/contracts/grant";
import type { ReclaimReceipt, StorageReclaim, StorageShown } from "@ownmcp/contracts/storage";
import { checkGrant, listed } from "@ownmcp/core/grant";
import { Result } from "effect";
import type { Link } from "../src/lib/links.ts";
import type { EngineState } from "../src/lib/shell.ts";

type Listener = { readonly onmessage: (message: unknown) => void };

type Restart = { readonly episode: number; readonly settle: (accepted: boolean) => void };

type Listed = { readonly selector: string; readonly label: string; readonly integration: string; readonly state: AccountState };

type Offered = { readonly name: string; readonly effect: "read" | "write"; readonly origins: readonly string[]; readonly group?: string; readonly entities: readonly { readonly id: string; readonly label?: string }[] };

type Refused = { readonly refused: { readonly _tag: CatalogError["_tag"]; readonly [field: string]: unknown } };

type SignInTarget = { readonly integration: string; readonly account?: string };

type SignInAnswer = AccountConnectState extends infer S ? (S extends { readonly attempt: string } ? Omit<S, "attempt"> : never) : never;

type SignInMove = SignInAnswer | Refused;

type SignInCalls = { readonly starts: SignInTarget[]; readonly presents: string[]; readonly cancels: string[] };

type Offering = { readonly auth?: "browserSession" | "anonymous"; readonly label: string; readonly logo: string; readonly actions: readonly Offered[] };

type Row = { readonly grant: Grant; readonly revision: string };

type Access = { grant: Grant; revision: string; desktop: Row | null; accounts: readonly Listed[]; integrations: Readonly<Record<string, Offering>> };

type Json = null | boolean | number | string | readonly Json[] | { readonly [key: string]: Json };

type Installed = { readonly name: string; readonly integration: string; readonly description: string; readonly effect: "read" | "write"; readonly input: { readonly [key: string]: Json } };

type CatalogCall = { readonly tool: string; readonly account: string; readonly input: { readonly [key: string]: Json }; readonly intentId?: string };

type Settling = { readonly outcome: "committed" | "rejected" | "maybe_committed"; readonly error: CatalogError };

type Attempt = { readonly attemptId: string; readonly outcome: Settling["outcome"] | "not_sent"; readonly content: string };

type Kept = "remaining" | ReclaimReceipt["skipped"][number]["reason"];

type Stored = { readonly shown: StorageShown | null; readonly unread: CatalogError | null; readonly keeps: Readonly<Record<string, Kept>>; readonly refusals: Readonly<Record<string, CatalogError>> };

type Answered = { readonly state: AccountState } | { readonly refused: CatalogError };

export type MockedShell = {
  answering: boolean;
  holding: readonly string[];
  links: readonly Link[];
  profiles: ReadonlyArray<{ readonly id: string; readonly label?: string; readonly usedAt?: string; readonly desktopControl: boolean }>;
  access: Access;
  storage: Stored;
  tools: readonly Installed[];
  results: Readonly<Record<string, Json>>;
  failing: CatalogError | null;
  settling: Settling | null;
  accountsFailing: CatalogError | null;
  unreadableSites: readonly string[];
  resume: Answered;
  pause: Answered;
  disconnect: Answered;
  refusing: unknown;
  signInRefusal: Refused | null;
  signInOpens: SignInMove;
  savingSignIn: boolean;
  followsWithin: number;
  readonly signIns: SignInCalls;
  readonly order: string[];
  readonly signInStartsElsewhere: (target: SignInTarget) => string;
  readonly moveSignIn: (move: SignInMove, attempt?: string) => void;
  readonly runningAttempts: () => readonly string[];
  readonly restartEngine: () => void;
  readonly saves: unknown[];
  readonly resumes: string[];
  readonly pauses: string[];
  readonly disconnects: string[];
  readonly requests: string[];
  readonly calls: CatalogCall[];
  readonly writes: CatalogCall[];
  readonly reclaims: StorageReclaim[];
  readonly phase: (state: EngineState) => void;
  readonly listeners: () => number;
  readonly restarts: () => readonly number[];
  readonly answer: (index: number, accepted: boolean) => void;
  readonly held: () => number;
  readonly refused: () => number;
  readonly attempts: () => number;
  readonly release: (tag?: string) => void;
};

declare global {
  interface Window {
    ownmcpShell: MockedShell;
  }
}

const isListener = (value: unknown): value is Listener => typeof value === "object" && value !== null && "onmessage" in value && typeof value.onmessage === "function";

const channelOf = (payload: unknown, key: string) => (typeof payload === "object" && payload !== null && key in payload ? Object.getOwnPropertyDescriptor(payload, key)?.value : undefined);

const listenerOf = (payload: unknown, key = "listener") => {
  const value: unknown = channelOf(payload, key);
  return isListener(value) ? value : undefined;
};

const episodeOf = (payload: unknown) => {
  const value: unknown = channelOf(payload, "episode");
  return typeof value === "number" ? value : -1;
};

const answers: Readonly<Record<string, unknown>> = {
  "settings show": { autostart: true },
  "status show": { version: "0.1.0" },
  "client group": { id: "claude-desktop", label: "Claude Desktop", desktopControl: true },
};

const isSave = (payload: unknown): payload is { readonly grant: Grant; readonly expectedRevision: string } => typeof payload === "object" && payload !== null && "grant" in payload && "expectedRevision" in payload;

const isCall = (payload: unknown): payload is CatalogCall => typeof payload === "object" && payload !== null && "tool" in payload && "account" in payload && "input" in payload;

const closed = (principal: Principal): Grant => ({ principal, selection: { kind: "namedAccounts" }, newTools: "level", known: [], entries: [] });

const rowOf = (access: Access, principal: unknown): Row | undefined => {
  if (typeof principal !== "object" || principal === null || !("entry" in principal)) return undefined;
  if (principal.entry === "desktop") return access.desktop ?? { grant: closed({ entry: "desktop" }), revision: "r0" };
  const own = access.grant.principal;
  return own.entry === "stdio" && "profile" in principal && principal.profile === own.profile ? { grant: access.grant, revision: access.revision } : undefined;
};

const unknownProfile: CatalogError = { _tag: "InputInvalid", details: [{ origin: "core", text: "No client profile has this name on this device." }], paths: ["/principal"] };

const unknownTool = (tool: string): CatalogError => ({ _tag: "InputInvalid", details: [{ origin: "core", text: "No tool of this name is in catalog list." }, { origin: "caller", text: tool }], paths: ["/tool"] });

const desktopView = () => {
  const { access, tools } = window.ownmcpShell;
  const grant = rowOf(access, { entry: "desktop" })?.grant ?? closed({ entry: "desktop" });
  const resources = access.accounts.map(({ selector, integration }) => ({ kind: "account" as const, account: selector, integration }));
  const current = tools.map(({ name, integration, effect }) => ({ name, integration, effect }));
  const shown = listed(grant, resources, current);
  return { grant, resources, current, shown: tools.filter((tool) => shown.some(({ name, integration }) => name === tool.name && integration === tool.integration)) };
};

const journalKey = "ownmcp-mock.journal";

const journal = new Map<string, Attempt>(JSON.parse(sessionStorage.getItem(journalKey) ?? "[]"));

const contentOf = ({ tool, account, input }: CatalogCall) => JSON.stringify([tool, account, Object.entries(input).sort(([left], [right]) => (left < right ? -1 : 1))]);

const otherContent: CatalogError = { _tag: "InputInvalid", details: [{ origin: "core", text: "The intent id already names a call with other content." }], reason: "intentConflict" };

const written = (call: CatalogCall): unknown => {
  const { access, settling, results, writes } = window.ownmcpShell;
  const known = call.intentId === undefined ? undefined : journal.get(call.intentId);
  if (known !== undefined && known.content !== contentOf(call)) return { refused: otherContent };
  if (known?.outcome === "committed") return { result: { duplicateOf: known.attemptId, outcome: known.outcome } };
  if (known !== undefined && known.outcome !== "not_sent") return { refused: { _tag: known.outcome === "rejected" ? "AttemptRejected" : "OutcomeUnknown" } };
  const paused = access.accounts.some(({ selector, state }) => selector === call.account && state === "paused");
  const attempt: Attempt = { attemptId: crypto.randomUUID(), outcome: paused ? "not_sent" : (settling?.outcome ?? "committed"), content: contentOf(call) };
  if (call.intentId !== undefined) journal.set(call.intentId, attempt);
  sessionStorage.setItem(journalKey, JSON.stringify([...journal]));
  if (paused) return { refused: { _tag: "AccountPaused" } };
  writes.push(call);
  return settling === null ? { result: results[call.tool] ?? {}, attemptId: attempt.attemptId } : { refused: settling.error };
};

const called = (payload: unknown): unknown => {
  if (!isCall(payload)) return undefined;
  window.ownmcpShell.calls.push(payload);
  const { grant, resources, current, shown } = desktopView();
  if (!shown.some(({ name }) => name === payload.tool)) return { refused: unknownTool(payload.tool) };
  if (window.ownmcpShell.failing !== null) return { refused: window.ownmcpShell.failing };
  if (Result.isFailure(checkGrant(grant, resources, current, { tool: payload.tool, account: payload.account }))) return { refused: { _tag: "GrantDenied" } };
  return current.some(({ name, effect }) => name === payload.tool && effect === "write") ? written(payload) : { result: window.ownmcpShell.results[payload.tool] ?? {} };
};

const isReclaim = (payload: unknown): payload is StorageReclaim => typeof payload === "object" && payload !== null && "selections" in payload && Array.isArray(payload.selections);

const mixedDestinations: CatalogError = {
  _tag: "InputInvalid",
  details: [{ origin: "core", text: "The selections lie on more than one destination. Reclaim the selections of one destination per call." }],
  paths: ["/selections"],
};

const notReported = { apparent: { unknown: "notReported" }, allocated: { unknown: "notReported" } } as const;

const shownStorage = (): StorageShown => {
  const { access, storage } = window.ownmcpShell;
  return storage.shown ?? { destinations: [], selections: [], accounts: access.accounts.map(({ selector }) => ({ selector, ...notReported })), other: notReported };
};

const reclaimed = (payload: unknown): ReclaimReceipt | { readonly refused: CatalogError } | undefined => {
  if (!isReclaim(payload)) return undefined;
  const { storage, reclaims } = window.ownmcpShell;
  const shown = shownStorage();
  reclaims.push(payload);
  const [destination = null, ...others] = new Set(shown.selections.filter(({ id }) => payload.selections.includes(id)).map((selection) => selection.destination));
  if (others.length > 0) return { refused: mixedDestinations };
  const refused = destination === null ? undefined : storage.refusals[destination];
  if (refused !== undefined) return { refused };
  const completed = payload.selections.filter((id) => storage.keeps[id] === undefined);
  window.ownmcpShell.storage = { ...storage, shown: { ...shown, selections: shown.selections.filter(({ id }) => !completed.includes(id)) } };
  return {
    completed,
    remaining: payload.selections.filter((id) => storage.keeps[id] === "remaining"),
    skipped: payload.selections.flatMap((id) => {
      const reason = storage.keeps[id];
      return reason === undefined || reason === "remaining" ? [] : [{ id, reason }];
    }),
    capacity: { destination, available: 250_000_000_000 },
  };
};

const unknownIntegration = (integration: string): CatalogError => ({
  _tag: "InputInvalid",
  details: [{ origin: "core", text: "No installed integration has this name on this device." }, { origin: "caller", text: integration }],
  paths: ["/integration"],
});

const switched = (account: unknown, answer: Answered, calls: string[]): unknown => {
  if (typeof account !== "string") return undefined;
  const { access } = window.ownmcpShell;
  calls.push(account);
  if ("refused" in answer) return answer;
  window.ownmcpShell.access = { ...access, accounts: access.accounts.map((held) => (held.selector === account ? { ...held, state: answer.state } : held)) };
  return { account, state: answer.state };
};

type MockedSignIn = { readonly attempt: string; readonly target: SignInTarget; state: SignInMove; waiting: ReadonlyArray<() => void> };

let mockedSignIns: ReadonlyArray<MockedSignIn> = [];

const isOver = (state: SignInMove) => "refused" in state || state.state === "connected" || state.state === "cancelled";

const signInAnswer = ({ attempt, state }: MockedSignIn) => ("refused" in state ? state : { ...state, attempt });

const startSignIn = (target: SignInTarget): MockedSignIn => {
  const running = mockedSignIns.find((held) => !isOver(held.state) && held.target.integration === target.integration && (held.target.account === target.account || held.target.account === undefined || target.account === undefined));
  if (running !== undefined) return running;
  const attempt = `0190f3a0-0000-7000-8000-${String(mockedSignIns.length + 1).padStart(12, "0")}`;
  const started: MockedSignIn = { attempt, target, state: window.ownmcpShell.signInOpens, waiting: [] };
  mockedSignIns = [...mockedSignIns, started];
  return started;
};

const settleSignIn = (held: MockedSignIn, state: SignInMove) => {
  held.state = state;
  for (const answer of held.waiting) answer();
};

const runningSignIns = (): ReadonlyArray<RunningConnect> =>
  mockedSignIns.flatMap(({ attempt, target, state }) => {
    if ("refused" in state) return [];
    const phase: ConnectPhase | undefined = state.state === "opening" || state.state === "waiting" || state.state === "checking" ? state.state : undefined;
    return phase === undefined ? [] : [{ attempt, ...target, state: phase }];
  });

const connecting = (payload: unknown): unknown => {
  const { access, signInRefusal, signIns, savingSignIn } = window.ownmcpShell;
  const [form, attempt, known, integration, account] = ["form", "attempt", "state", "integration", "account"].map((key): unknown => channelOf(payload, key));
  if (attempt === undefined) {
    const target = typeof account === "string" ? { integration: access.accounts.find(({ selector }) => selector === account)?.integration ?? "", account } : { integration: String(integration) };
    signIns.starts.push(target);
    return signInRefusal ?? signInAnswer(startSignIn(target));
  }
  const held = mockedSignIns.find((one) => one.attempt === attempt);
  if (held === undefined) return { refused: { _tag: "ReceiptUnavailable" } };
  if (form === "present") signIns.presents.push(held.attempt);
  if (form === "cancel") {
    signIns.cancels.push(held.attempt);
    if (!isOver(held.state) && !savingSignIn) settleSignIn(held, { state: "cancelled", by: "caller" });
  }
  if (form === "follow" && "state" in held.state && held.state.state === known) return { later: (answer: () => void) => {
        const once = () => {
          if (!held.waiting.includes(once)) return;
          held.waiting = held.waiting.filter((other) => other !== once);
          answer();
        };
        held.waiting = [...held.waiting, once];
        setTimeout(once, window.ownmcpShell.followsWithin);
      }, answer: () => signInAnswer(held) } satisfies Later;
  return signInAnswer(held);
};

type Later = { readonly later: (answer: () => void) => void; readonly answer: () => unknown };

const isLater = (value: unknown): value is Later => typeof value === "object" && value !== null && "later" in value;

let revisions = 1;
let attempts = 0;

const answerOf = (tag: string, payload: unknown): unknown => {
  const access = window.ownmcpShell.access;
  switch (tag) {
    case "client access": {
      const row = rowOf(access, channelOf(payload, "principal"));
      return row === undefined ? { refused: unknownProfile } : { grant: row.grant, revision: row.revision };
    }
    case "catalog list":
      return { tools: desktopView().shown };
    case "catalog call":
      return called(payload);
    case "storage show": {
      const { unread } = window.ownmcpShell.storage;
      return unread === null ? shownStorage() : { refused: unread };
    }
    case "storage reclaim":
      return reclaimed(payload);
    case "client list":
      return { profiles: window.ownmcpShell.profiles };
    case "account list":
      return window.ownmcpShell.accountsFailing === null ? { accounts: access.accounts.map((held) => ({ ...held, executionPlacement: "device" })), ...(runningSignIns().length === 0 ? {} : { attempts: runningSignIns() }) } : { refused: window.ownmcpShell.accountsFailing };
    case "account connect":
      return connecting(payload);
    case "integration list":
      return {
        integrations: Object.entries(access.integrations)
          .filter(([integration]) => !window.ownmcpShell.unreadableSites.includes(integration))
          .map(([integration, { label, logo, auth = "browserSession" }]) => ({ integration, label, logo, auth })),
      };
    case "account resume":
      return switched(channelOf(payload, "account"), window.ownmcpShell.resume, window.ownmcpShell.resumes);
    case "account pause":
      return switched(channelOf(payload, "account"), window.ownmcpShell.pause, window.ownmcpShell.pauses);
    case "account disconnect":
      return switched(channelOf(payload, "account"), window.ownmcpShell.disconnect, window.ownmcpShell.disconnects);
    case "integration actions": {
      const integration: unknown = channelOf(payload, "integration");
      if (typeof integration === "string" && window.ownmcpShell.unreadableSites.includes(integration)) return { refused: unknownIntegration(integration) };
      const offering = typeof integration === "string" ? access.integrations[integration] : undefined;
      return typeof integration === "string" && offering !== undefined ? { integration, label: offering.label, logo: offering.logo, actions: offering.actions } : undefined;
    }
    case "client grant": {
      if (!isSave(payload)) return undefined;
      attempts += 1;
      if (window.ownmcpShell.refusing !== null) return { refused: window.ownmcpShell.refusing };
      const row = rowOf(access, payload.grant.principal);
      if (row === undefined) return { refused: unknownProfile };
      if (payload.expectedRevision !== row.revision) return { refused: { _tag: "SettingsConflict", read: "client access" } };
      window.ownmcpShell.saves.push(payload);
      revisions += 1;
      const saved = { grant: payload.grant, revision: `r${revisions}` };
      window.ownmcpShell.access = payload.grant.principal.entry === "desktop" ? { ...access, desktop: saved } : { ...access, ...saved };
      return saved;
    }
    default:
      return answers[tag];
  }
};

const phases = new Map<number, Listener>();
let subscribed = 0;
let snapshot: EngineState = { phase: "starting", since: Date.now(), episode: 0, version: "0.1.0" };
let held: ReadonlyArray<{ readonly tag: string; readonly send: () => void }> = [];
const restarts: Restart[] = [];
const connections = new Map<number, Listener>();
let opened = 0;
let refused = 0;

const reply = (body: unknown, connection: number) => {
  const engine = connections.get(connection);
  if (!(body instanceof Uint8Array) || engine === undefined) return;
  for (const line of new TextDecoder().decode(body).split("\n")) {
    if (line === "") continue;
    const request: unknown = JSON.parse(line);
    if (typeof request !== "object" || request === null || !("_tag" in request)) continue;
    const answer = (message: unknown) => setTimeout(() => connections.get(connection)?.onmessage(new TextEncoder().encode(`${JSON.stringify(message)}\n`).buffer));
    if (request._tag === "Ping") answer({ _tag: "Pong" });
    if (request._tag !== "Request" || !("id" in request) || !("tag" in request)) continue;
    const tag = String(request.tag);
    window.ownmcpShell.requests.push(tag);
    if (tag === "account connect") window.ownmcpShell.order.push(`${String(channelOf("payload" in request ? request.payload : undefined, "form") ?? "start")} on pipe ${connection}`);
    const value = answerOf(tag, "payload" in request ? request.payload : undefined);
    if (value === undefined) continue;
    const { id } = request;
    const send = () => {
      const settled = isLater(value) ? value.answer() : value;
      const exit = typeof settled === "object" && settled !== null && "refused" in settled ? { _tag: "Failure", cause: [{ _tag: "Fail", error: settled.refused }] } : { _tag: "Success", value: settled };
      answer({ _tag: "Exit", requestId: id, exit });
    };
    if (isLater(value)) {
      value.later(send);
      continue;
    }
    if (window.ownmcpShell.holding.includes(tag)) held = [...held, { tag, send }];
    else send();
  }
};

window.ownmcpShell = {
  answering: false,
  holding: [],
  links: [],
  access: {
    grant: {
      principal: { entry: "stdio", profile: "claude-desktop" },
      selection: { kind: "allAccounts", defaultLevel: "readWrite" },
      newTools: "level",
      known: [],
      entries: [{ kind: "account", account: "alex-morgan-consulting", integration: "linkedin", level: "read", exceptions: ["send_message"] }],
    },
    revision: "r1",
    desktop: null,
    accounts: [
      { selector: "alex-morgan", label: "alex-morgan", integration: "linkedin", state: "active" },
      { selector: "alex-morgan-consulting", label: "alex-morgan-consulting", integration: "linkedin", state: "active" },
    ],
    integrations: {
      linkedin: {
        label: "LinkedIn",
        logo: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="black" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M16 8a6 6 0 0 1 6 6v7h-4v-7a2 2 0 0 0-2-2 2 2 0 0 0-2 2v7h-4v-7a6 6 0 0 1 6-6z"/><rect width="4" height="12" x="2" y="9"/><circle cx="4" cy="4" r="2"/></svg>',
        actions: [
          { name: "read_inbox", effect: "read", origins: ["https://www.linkedin.com"], group: "Messages", entities: [{ id: "conversation", label: "Conversations" }] },
          { name: "send_message", effect: "write", origins: ["https://www.linkedin.com"], group: "Messages", entities: [{ id: "message", label: "Messages" }] },
        ],
      },
    },
  },
  tools: [
    {
      name: "search_people",
      integration: "linkedin",
      description: "Finds people by name, company or title.",
      effect: "read",
      input: { type: "object", properties: { keywords: { type: "string" }, location: { type: "string" }, limit: { type: "integer", minimum: 1, maximum: 50 } }, additionalProperties: false },
    },
    {
      name: "send_message",
      integration: "linkedin",
      description: "Sends a message to a conversation.",
      effect: "write",
      input: { type: "object", properties: { conversation: { type: "string" }, text: { type: "string", minLength: 1 } }, required: ["conversation", "text"], additionalProperties: false },
    },
  ],
  results: {
    search_people: {
      people: [
        { name: "Dana Whitfield", headline: "Product Designer at Northwind Labs, Berlin" },
        { name: "Priya Raman", headline: "Senior Product Designer at Fabrikam Mobility, Berlin" },
      ],
    },
    send_message: { id: "c-1-m2" },
  },
  profiles: [{ id: "claude-desktop", label: "Claude Desktop", desktopControl: false }],
  storage: { shown: null, unread: null, keeps: {}, refusals: {} },
  failing: null,
  settling: null,
  accountsFailing: null,
  unreadableSites: [],
  resume: { state: "active" },
  pause: { state: "paused" },
  disconnect: { state: "disconnected" },
  refusing: null,
  signInRefusal: null,
  signInOpens: { state: "opening" },
  savingSignIn: false,
  followsWithin: 1_000,
  signIns: { starts: [], presents: [], cancels: [] },
  order: [],
  signInStartsElsewhere: (target) => startSignIn(target).attempt,
  moveSignIn: (move, attempt) => {
    const held = mockedSignIns.findLast((one) => attempt === undefined || one.attempt === attempt);
    if (held !== undefined) settleSignIn(held, move);
  },
  runningAttempts: () => runningSignIns().map(({ attempt }) => attempt),
  restartEngine: () => {
    window.ownmcpShell.answering = false;
    mockedSignIns = [];
    snapshot = { ...snapshot, phase: "restarting", episode: snapshot.episode + 1 };
    for (const listener of phases.values()) listener.onmessage(snapshot);
    for (const [id, listener] of connections) {
      connections.delete(id);
      listener.onmessage(new ArrayBuffer(0));
    }
  },
  saves: [],
  resumes: [],
  pauses: [],
  disconnects: [],
  requests: [],
  calls: [],
  writes: [],
  reclaims: [],
  phase: (state) => {
    snapshot = state;
    for (const listener of phases.values()) listener.onmessage(state);
  },
  listeners: () => phases.size,
  restarts: () => restarts.map((restart) => restart.episode),
  answer: (index, accepted) => restarts[index]?.settle(accepted),
  held: () => held.length,
  refused: () => refused,
  attempts: () => attempts,
  release: (tag) => {
    const released = (other: string) => tag === undefined || other === tag;
    const ready = held.filter((reply) => released(reply.tag));
    window.ownmcpShell.holding = window.ownmcpShell.holding.filter((other) => !released(other));
    held = held.filter((reply) => !released(reply.tag));
    for (const { send } of ready) send();
  },
};

mockIPC((command, payload) => {
  switch (command) {
    case "links":
      listenerOf(payload)?.onmessage([1, window.ownmcpShell.links]);
      return null;
    case "phases": {
      const listener = listenerOf(payload);
      if (listener === undefined) return 0;
      listener.onmessage(snapshot);
      subscribed += 1;
      phases.set(subscribed, listener);
      return subscribed;
    }
    case "restart":
      return new Promise((resolve, reject) => {
        restarts.push({ episode: episodeOf(payload), settle: (accepted) => (accepted ? resolve(null) : reject({ refused: "not_stopped" })) });
      });
    case "phases_close":
      phases.delete(Number(channelOf(payload, "id")));
      return null;
    case "device_name":
      return "MacBook Pro";
    case "shown":
    case "links_applied":
      return null;
    case "engine_front":
      window.ownmcpShell.order.push(`front with ${connections.size === 0 ? "no pipe" : `pipe ${Math.max(...connections.keys())}`}`);
      return null;
    case "rpc_close":
      connections.delete(Number(channelOf(payload, "id")));
      return null;
    case "rpc_open": {
      const incoming = window.ownmcpShell.answering ? listenerOf(payload, "incoming") : undefined;
      if (incoming === undefined) {
        refused += 1;
        return Promise.reject("The engine is not ready.");
      }
      opened += 1;
      connections.set(opened, incoming);
      return opened;
    }
    default:
      return Promise.reject(`The shell has no command ${command}.`);
  }
});

type Internals = { invoke: (command: string, payload?: unknown, options?: { readonly headers?: Readonly<Record<string, string>> }) => Promise<unknown> };

const internals = (window as unknown as { __TAURI_INTERNALS__: Internals }).__TAURI_INTERNALS__;
const mocked = internals.invoke;
internals.invoke = (command, payload, options) => {
  if (command !== "rpc_send") return mocked(command, payload, options);
  reply(payload, Number(options?.headers?.["ownmcp-connection"]));
  return Promise.resolve(null);
};
