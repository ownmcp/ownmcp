import { mockIPC } from "@tauri-apps/api/mocks";
import type { Connected, ConnectRequest, Detected, Disconnected, Setup, UndoRequest } from "@ownmcp.dev/actions/clients";
import type { ClientRegistration, RegistrationsUnread } from "@ownmcp.dev/actions/registry";
import type { AccountDeletion, AccountDeletionRequest, AccountFiles, ClassResult, FolderOpened } from "@ownmcp.dev/contracts/account-data";
import type { ListedWrite } from "@ownmcp.dev/contracts/attempt";
import type { CaptureOwner } from "@ownmcp.dev/contracts/capture";
import type { AccountConnectState, ConnectPhase, RunningConnect } from "@ownmcp.dev/contracts/connect";
import type { DeviceAttempt } from "@ownmcp.dev/contracts/device-activity";
import type { CatalogError } from "@ownmcp.dev/contracts/errors";
import type { AccountState, Grant, Principal, RegistryShown } from "@ownmcp.dev/contracts/grant";
import type { ActivityChange, LimitChange, LimitEdit, LimitRow, RuleShown, ScheduleChange, ScheduleReplacement, ScheduleShown } from "@ownmcp.dev/contracts/settings";
import type { CheckedStore, ReclaimReceipt, StorageReclaim, StorageRenewal, StorageShown, UsedLimit } from "@ownmcp.dev/contracts/storage";
import type { RouteShown } from "@ownmcp.dev/contracts/tailscale";
import { checkGrant, listed } from "@ownmcp.dev/core/grant";
import { Result } from "effect";
import type { Link } from "../src/lib/links.ts";
import type { EngineState, Update, Updates } from "../src/lib/shell.ts";

type Listener = { readonly onmessage: (message: unknown) => void };

type Restart = { readonly episode: number; readonly settle: (accepted: boolean) => void };

type Listed = { readonly selector: string; readonly label: string; readonly integration: string; readonly state: AccountState };

type Offered = { readonly name: string; readonly effect: "read" | "write"; readonly origins: readonly string[]; readonly group?: string; readonly entities: readonly { readonly id: string; readonly label?: string }[] };

type Refused = { readonly refused: { readonly _tag: CatalogError["_tag"]; readonly [field: string]: unknown } };

type SignInTarget = { readonly integration: string; readonly account?: string };

type SignInAnswer = typeof AccountConnectState.Encoded extends infer S ? (S extends { readonly attempt: string } ? Omit<S, "attempt"> : never) : never;

type SignInMove = SignInAnswer | Refused;

type SignInCalls = { readonly starts: SignInTarget[]; readonly presents: string[]; readonly cancels: string[] };

type Offering = { readonly auth?: "browserSession" | "anonymous"; readonly label: string; readonly logo: string; readonly actions: readonly Offered[] };

type Row = { readonly grant: Grant; readonly revision: string };

type Access = { grant: Grant; revision: string; desktop: Row | null; accounts: readonly Listed[]; integrations: Readonly<Record<string, Offering>> };

type Json = null | boolean | number | string | readonly Json[] | { readonly [key: string]: Json };

type Installed = { readonly name: string; readonly integration: string; readonly description: string; readonly effect: "read" | "write"; readonly input: { readonly [key: string]: Json } };

type CatalogCall = { readonly tool: string; readonly account: string; readonly input: { readonly [key: string]: Json }; readonly intentId?: string; readonly repeatOf?: string };

type Settling = { readonly outcome: "committed" | "rejected" | "maybe_committed" | "pending"; readonly error: CatalogError; readonly ago?: number };

type Attempt = { readonly attemptId: string; readonly outcome: Settling["outcome"] | "not_sent"; readonly content: string; readonly at: number; readonly asked?: boolean; readonly copy?: string };

type Kept = "remaining" | ReclaimReceipt["skipped"][number]["reason"];

type Stored = { readonly shown: StorageShown | null; readonly unread: CatalogError | null; readonly keeps: Readonly<Record<string, Kept>>; readonly refusals: Readonly<Record<string, CatalogError>> };

type Limit = Pick<LimitRow, "key" | "name" | "label" | "window" | "configured" | "maximum" | "spentReason"> & { readonly resetAt?: string; readonly spent?: number };

type Store = typeof CheckedStore.Encoded;

type LimitSetting = typeof LimitEdit.Type;

type Limited = { readonly rows: readonly Limit[]; readonly unread: CatalogError | null; readonly refused: CatalogError | null };

type RuleRow = typeof RuleShown.Encoded;

type Scheduled = { readonly on: boolean; readonly rules: readonly RuleRow[]; readonly closedDates: readonly string[]; readonly revision: string; readonly from: string; readonly unread: CatalogError | null; readonly refused: CatalogError | null };

type ScheduleSetting = { readonly action: "schedule set" | "schedule off"; readonly account: string; readonly expectedRevision: string } & Partial<Pick<typeof ScheduleReplacement.Encoded, "rules" | "on" | "closedDates">>;

type Answered = { readonly state: AccountState } | { readonly refused: CatalogError };

type Deleting = (Omit<AccountDeletion, "account" | "files" | "kept"> & Partial<Pick<AccountDeletion, "files" | "kept">>) | { readonly refused: CatalogError };

type SavedFiles = Omit<AccountFiles, "account">;

type Activity = {
  readonly writes: ReadonlyArray<typeof ListedWrite.Encoded>;
  readonly changes: Readonly<Record<string, ReadonlyArray<typeof ActivityChange.Encoded>>>;
  readonly device: ReadonlyArray<typeof DeviceAttempt.Encoded>;
  readonly journalSince: string | null;
  readonly refused: Readonly<Record<string, CatalogError>>;
  readonly restores: ReadonlyArray<unknown>;
};

type Routed = { readonly shown: typeof RouteShown.Encoded; readonly unread: CatalogError | null; readonly turned: typeof RouteShown.Encoded | Refused | null };

export type MockedShell = {
  answering: boolean;
  holding: readonly string[];
  links: readonly Link[];
  profiles: ReadonlyArray<{ readonly id: string; readonly label?: string; readonly usedAt?: string; readonly answeredAt?: string; readonly connectionEndedAt?: string; readonly programs?: readonly string[]; readonly desktopControl: boolean; readonly disconnected?: true }>;
  registrations: ReadonlyArray<typeof ClientRegistration.Encoded>;
  registrationsUnread: RegistrationsUnread | null;
  keptRegistrations: Readonly<Record<string, CatalogError>>;
  found: readonly Detected[];
  setup: Setup["clients"];
  connects: Connected | Refused;
  undoes: Disconnected | Refused;
  access: Access;
  grants: Readonly<Record<string, Grant>>;
  unreadableGrants: readonly string[];
  interrupting: readonly string[];
  storage: Stored;
  tools: readonly Installed[];
  results: Readonly<Record<string, Json>>;
  failing: CatalogError | null;
  settling: Settling | null;
  accountsFailing: CatalogError | null;
  unreadableSites: readonly string[];
  newerVersions: Readonly<Record<string, string>>;
  whyAbsent: CatalogError;
  resume: Answered;
  pause: Answered;
  disconnect: Answered;
  limits: Limited;
  ownLimits: Readonly<Record<string, Limited>>;
  ownSchedules: Readonly<Record<string, Scheduled>>;
  schedule: Scheduled;
  deletion: Deleting;
  files: SavedFiles;
  filesFailing: CatalogError | null;
  folder: FolderOpened | { readonly refused: CatalogError };
  recorded: readonly CaptureOwner[] | Refused;
  stores: readonly Store[];
  renewal: CatalogError | null;
  usedLimits: readonly (typeof UsedLimit.Encoded)[];
  startFresh: string | null;
  registry: typeof RegistryShown.Encoded | null;
  activity: Activity;
  route: Routed;
  refusing: unknown;
  settings: { readonly autostart: boolean; readonly updates: boolean };
  settingRefusal: Extract<CatalogError, { readonly _tag: "SettingRefused" }> | null;
  settingChanges: unknown[];
  signInRefusal: Refused | null;
  signInOpens: SignInMove;
  savingSignIn: boolean;
  followsWithin: number;
  readonly signIns: SignInCalls;
  readonly order: string[];
  readonly signInStartsElsewhere: (target: SignInTarget) => string;
  readonly moveSignIn: (move: SignInMove, attempt?: string) => void;
  readonly followedAttempts: () => readonly string[];
  readonly runningAttempts: () => readonly string[];
  readonly restartEngine: () => void;
  readonly cutConnections: () => void;
  readonly saves: unknown[];
  readonly connectRequests: (typeof ConnectRequest.Type)[];
  readonly undoRequests: (typeof UndoRequest.Type)[];
  readonly removals: string[];
  opensClaude: boolean;
  opensPlaces: boolean;
  placesOpened: string[];
  readonly bundleCalls: string[];
  readonly resumes: string[];
  readonly pauses: string[];
  readonly disconnects: string[];
  readonly deletions: AccountDeletionRequest[];
  readonly folderRequests: unknown[];
  readonly renewals: string[];
  readonly requests: string[];
  readonly calls: CatalogCall[];
  readonly writes: CatalogCall[];
  readonly looks: string[];
  readonly settles: (outcome: Settling["outcome"]) => void;
  readonly forgets: () => void;
  losing: boolean;
  remembers: boolean;
  readonly reclaims: StorageReclaim[];
  readonly routeTurns: unknown[];
  readonly limitSets: LimitSetting[];
  readonly scheduleSets: ScheduleSetting[];
  readonly phase: (state: EngineState) => void;
  readonly listeners: () => number;
  readonly updates: (state: Updates) => void;
  readonly updateCalls: ("install" | "retry")[];
  updateAnswer: "moves" | "refuses" | "waits";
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
  "client group": { id: "claude-desktop", label: "Claude Desktop", desktopControl: true },
};

const interrupt = { _tag: "Failure", cause: [{ _tag: "Interrupt", fiberId: 104 }] };

const isSave = (payload: unknown): payload is { readonly grant: Grant; readonly expectedRevision: string } => typeof payload === "object" && payload !== null && "grant" in payload && "expectedRevision" in payload;

const isCall = (payload: unknown): payload is CatalogCall => typeof payload === "object" && payload !== null && "tool" in payload && "account" in payload && "input" in payload;

const closed = (principal: Principal): Grant => ({ principal, selection: { kind: "namedAccounts" }, newTools: "level", known: [], entries: [] });

const rowOf = (access: Access, principal: unknown): Row | undefined => {
  if (typeof principal !== "object" || principal === null || !("entry" in principal)) return undefined;
  if (principal.entry === "desktop") return access.desktop ?? { grant: closed({ entry: "desktop" }), revision: "r0" };
  if ("clientId" in principal && typeof principal.clientId === "string") {
    const { clientId } = principal;
    const held = window.ownmcpShell.registrations.find((other) => other.clientId === clientId && other.disconnected !== true);
    const { grants } = window.ownmcpShell;
    return held === undefined ? undefined : { grant: grants[clientId] ?? { ...closed({ entry: "tailscale", issuer: held.issuer, clientId }), selection: { kind: "allAccounts", defaultLevel: "readWrite" } }, revision: "r0" };
  }
  if (!("profile" in principal) || typeof principal.profile !== "string") return undefined;
  const { profile } = principal;
  const { grants, profiles, unreadableGrants } = window.ownmcpShell;
  const own = access.grant.principal;
  if (unreadableGrants.includes(profile)) return undefined;
  if (own.entry === "stdio" && profile === own.profile && grants[profile] === undefined) return { grant: access.grant, revision: access.revision };
  return profiles.some(({ id }) => id === profile) ? { grant: grants[profile] ?? closed({ entry: "stdio", profile }), revision: "r0" } : undefined;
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

const unknownRepeat: CatalogError = { _tag: "InputInvalid", details: [{ origin: "core", text: "The repeated call names no earlier write of this account and action with the same content." }], paths: ["/repeatOf"] };

const otherContent: CatalogError = { _tag: "InputInvalid", details: [{ origin: "core", text: "The intent id already names a call with other content." }], reason: "intentConflict" };

const underway = 60_000;

const keepJournal = () => sessionStorage.setItem(journalKey, JSON.stringify([...journal]));

const attemptNamed = (attemptId: unknown) => [...journal].find(([, held]) => held.attemptId === attemptId);

const change = (name: string, attempt: Attempt) => {
  journal.set(name, attempt);
  keepJournal();
};

const sends = (call: CatalogCall, name: string | undefined): unknown => {
  const { access, settling, results, writes } = window.ownmcpShell;
  const paused = access.accounts.some(({ selector, state }) => selector === call.account && state === "paused");
  const attempt: Attempt = { attemptId: crypto.randomUUID(), outcome: paused ? "not_sent" : (settling?.outcome ?? "committed"), content: contentOf(call), at: Date.now() - (settling?.ago ?? 0) };
  if (name !== undefined) change(name, attempt);
  if (paused) return { refused: { _tag: "AccountPaused" } };
  writes.push(call);
  return settling === null ? { result: results[call.tool] ?? {}, attemptId: attempt.attemptId } : { refused: settling.error };
};

const isOpen = ({ outcome }: Attempt) => outcome === "maybe_committed" || outcome === "pending";

const asked = (name: string, attempt: Attempt) => {
  change(name, { ...attempt, asked: true });
  const until = attempt.at + underway;
  return { refused: { _tag: "AttemptOpen", attempt: attempt.attemptId, ...(until > Date.now() ? { until: new Date(until).toISOString() } : {}) } };
};

const heldBack = (name: string, attempt: Attempt) => {
  change(name, { ...attempt, asked: false });
  return { refused: { _tag: "AttemptHeld", attempt: attempt.attemptId, reason: "sent" } };
};

const copied = (call: CatalogCall): unknown => {
  const found = attemptNamed(call.repeatOf);
  if (found === undefined || found[1].content !== contentOf(call)) return { refused: unknownRepeat };
  const [name, named] = found;
  if (named.outcome === "pending" || (isOpen(named) && named.at + underway > Date.now())) return asked(name, named);
  const copy = named.copy === undefined ? undefined : attemptNamed(named.copy);
  if (copy !== undefined && isOpen(copy[1])) return asked(...copy);
  if (copy?.[1].outcome === "committed") return { result: { duplicateOf: copy[1].attemptId, outcome: "committed" } };
  if (named.outcome === "committed" && named.asked === true) {
    return heldBack(name, named);
  }
  const next = `copy of ${named.attemptId}`;
  const answer = sends(call, next);
  change(name, { ...named, copy: journal.get(next)?.attemptId ?? "" });
  return answer;
};

const written = (call: CatalogCall): unknown => {
  if (call.repeatOf !== undefined) return copied(call);
  const known = call.intentId === undefined ? undefined : journal.get(call.intentId);
  if (known !== undefined && known.content !== contentOf(call)) return { refused: otherContent };
  if (known?.outcome === "committed") return { result: { duplicateOf: known.attemptId, outcome: known.outcome } };
  if (known !== undefined && known.outcome !== "not_sent") return { refused: { _tag: known.outcome === "rejected" ? "AttemptRejected" : "OutcomeUnknown" } };
  const earlier = [...journal].findLast(([, held]) => held.content === contentOf(call) && (isOpen(held) || (window.ownmcpShell.remembers && held.outcome === "committed")));
  if (earlier === undefined) return sends(call, call.intentId);
  return isOpen(earlier[1]) ? asked(...earlier) : heldBack(...earlier);
};

const shownAttempt = (payload: unknown): unknown => {
  const { attemptId, intentId } = Object(payload);
  const held = attemptId === undefined ? journal.get(String(intentId)) : attemptNamed(attemptId)?.[1];
  window.ownmcpShell.looks.push(String(attemptId ?? intentId));
  if (held === undefined) return { state: "absent" };
  const settled = { principal: { entry: "desktop" }, settledAt: new Date(held.at).toISOString() };
  switch (held.outcome) {
    case "pending":
      return { state: held.outcome, attemptId: held.attemptId, principal: settled.principal };
    case "maybe_committed":
      return { state: held.outcome, retry: "check_first", attemptId: held.attemptId, until: new Date(held.at + underway).toISOString(), ...settled };
    case "committed":
      return { state: held.outcome, receipt: held.attemptId, value: null, continuation: null, ...settled };
    case "not_sent":
    case "rejected":
      return { state: held.outcome, retry: "as_is", ...settled };
  }
};

const called = (payload: unknown): unknown => {
  if (!isCall(payload)) return undefined;
  window.ownmcpShell.calls.push(payload);
  const { grant, resources, current, shown } = desktopView();
  if (!shown.some(({ name }) => name === payload.tool)) return { refused: unknownTool(payload.tool) };
  if (window.ownmcpShell.failing !== null) return { refused: window.ownmcpShell.failing };
  if (Result.isFailure(checkGrant(grant, resources, current, { tool: payload.tool, account: payload.account }))) return { refused: { _tag: "GrantDenied" } };
  const answer = current.some(({ name, effect }) => name === payload.tool && effect === "write") ? written(payload) : { result: window.ownmcpShell.results[payload.tool] ?? {} };
  return window.ownmcpShell.losing ? { refused: { _tag: "OutcomeUnknown" } } : answer;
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

const unknownAccount = (account: string): CatalogError => ({
  _tag: "InputInvalid",
  details: [{ origin: "core", text: "No account of this name is connected on this device." }, { origin: "caller", text: account }],
  paths: ["/account"],
});

const enrolled = (account: unknown) => window.ownmcpShell.access.accounts.some(({ selector, state }) => selector === account && (state === "active" || state === "paused" || state === "checkpoint" || state === "signedOut"));

const limitedOf = (account: unknown): { readonly refused: CatalogError } | Limited => {
  const { access, limits, ownLimits, whyAbsent } = window.ownmcpShell;
  if (!enrolled(account)) return { refused: unknownAccount(String(account)) };
  return access.accounts.some(({ selector, integration }) => selector === account && !Object.hasOwn(access.integrations, integration)) ? { refused: whyAbsent } : (ownLimits[String(account)] ?? limits);
};

const shownLimits = (account: unknown): unknown => {
  const held = limitedOf(account);
  if (!("rows" in held)) return held;
  if (held.unread !== null) return { refused: held.unread };
  return { account, limits: held.rows.map((row) => ({ ...row, effective: row.configured.limit, shared: false, spent: row.spent ?? 0, remaining: Math.max(0, row.configured.limit - (row.spent ?? 0)), scope: "install", resetAt: row.resetAt ?? null })) };
};

const isLimitSetting = (payload: unknown): payload is LimitSetting => typeof payload === "object" && payload !== null && "key" in payload && "limit" in payload && "expectedRevision" in payload;

const setLimit = (payload: unknown): (typeof LimitChange.Encoded) | { readonly refused: CatalogError } | undefined => {
  if (!isLimitSetting(payload)) return undefined;
  const { limits, limitSets } = window.ownmcpShell;
  limitSets.push(payload);
  const held = limitedOf(payload.account);
  if (held.refused !== null) return { refused: held.refused };
  const row = limits.rows.find(({ key, name }) => key === payload.key && name === (payload.name ?? null));
  if (row === undefined || payload.limit > row.maximum) return { refused: { _tag: "InputInvalid", details: [{ origin: "core", text: "The limit exceeds the maximum." }], paths: ["/limit"], read: "limit show" } };
  if (row.configured.revision !== payload.expectedRevision) return { refused: { _tag: "SettingsConflict", read: "limit show" } };
  if (row.configured.limit === payload.limit) return { status: "unchanged", revision: row.configured.revision };
  const revision = `${row.configured.revision}+`;
  window.ownmcpShell.limits = { ...limits, rows: limits.rows.map((other) => (other === row ? { ...row, configured: { limit: payload.limit, revision } } : other)) };
  const receipt = { change: crypto.randomUUID(), account: payload.account, action: "set", key: row.key, name: row.name, before: row.configured.revision, after: revision, principal: "owner", entry: "local", at: new Date().toISOString(), history: "retained", reverses: null } as const;
  return { status: "applied", revision, limit: payload.limit, receipt };
};

const shownSchedule = (account: unknown): (typeof ScheduleShown.Encoded) | { readonly refused: CatalogError } => {
  if (!enrolled(account)) return { refused: unknownAccount(String(account)) };
  const { on, rules, closedDates, revision, from, unread } = window.ownmcpShell.ownSchedules[String(account)] ?? window.ownmcpShell.schedule;
  if (unread !== null) return { refused: unread };
  return { account: String(account), on, closedDates, rules, revision, from, until: new Date(Date.parse(from) + 604_800_000).toISOString() };
};

const changeSchedule = (setting: ScheduleSetting): (typeof ScheduleChange.Encoded) | { readonly refused: CatalogError } => {
  const { schedule, scheduleSets } = window.ownmcpShell;
  scheduleSets.push(setting);
  if (!enrolled(setting.account)) return { refused: unknownAccount(setting.account) };
  if (schedule.refused !== null) return { refused: schedule.refused };
  if (setting.expectedRevision !== schedule.revision) return { refused: { _tag: "SettingsConflict", read: "schedule show" } };
  const on = setting.action === "schedule set" && (setting.on ?? schedule.on);
  const rules = (setting.rules ?? schedule.rules).map(({ id = `r${schedule.rules.length + 1}`, rule }) => ({ id, rule, revision: `${id}.1`, next: schedule.rules.find((held) => held.id === id)?.next ?? null }));
  const closedDates = setting.closedDates ?? schedule.closedDates;
  const revision = `${schedule.revision}+`;
  window.ownmcpShell.schedule = { ...schedule, on, rules, closedDates, revision };
  const receipt = { change: crypto.randomUUID(), account: setting.account, action: setting.action === "schedule set" ? "replace" : "off", ruleId: null, before: schedule.revision, after: revision, principal: "local-user", entry: "local", at: new Date().toISOString(), history: "unsupported", reverses: null } as const;
  return { status: "applied", revision, schedule: { account: setting.account, on, closedDates, rules: rules.map(({ next: _next, ...entry }) => entry), revision }, receipt };
};

const isScheduleChange = (payload: unknown): payload is Omit<ScheduleSetting, "action"> => typeof payload === "object" && payload !== null && "account" in payload && "expectedRevision" in payload;

const isConnect = (payload: unknown): payload is typeof ConnectRequest.Type => typeof payload === "object" && payload !== null && "client" in payload;

const connectedNow = (payload: unknown): unknown => {
  if (!isConnect(payload)) return undefined;
  window.ownmcpShell.connectRequests.push(payload);
  return window.ownmcpShell.connects;
};

const undoneNow = (payload: unknown): unknown => {
  if (!isConnect(payload)) return undefined;
  window.ownmcpShell.undoRequests.push(payload);
  return window.ownmcpShell.undoes;
};

const listedClients = (payload: unknown): unknown => {
  const { profiles, registrations, registrationsUnread } = window.ownmcpShell;
  if (channelOf(payload, "profilesOnly") === true) return { profiles };
  return { profiles, ...(registrationsUnread === null ? { registrations } : { registrationsUnread }) };
};

const removedNow = (payload: unknown): unknown => {
  const clientId = String(channelOf(payload, "registration"));
  const { registrations, keptRegistrations, removals } = window.ownmcpShell;
  removals.push(clientId);
  const held = registrations.find((other) => other.clientId === clientId);
  const refused = keptRegistrations[clientId];
  if (refused !== undefined) return { refused };
  if (held === undefined) return { refused: { _tag: "InputInvalid", details: [{ origin: "core", text: "OwnMCP holds no access for this assistant." }], paths: ["/registration"] } };
  window.ownmcpShell.registrations = registrations.filter((other) => other !== held);
  return held;
};

const isDeletion = (payload: unknown): payload is AccountDeletionRequest => typeof payload === "object" && payload !== null && "account" in payload && "files" in payload;

const refusedDeletion = (text: string, path: string) => ({ refused: { _tag: "InputInvalid", details: [{ origin: "core", text }], paths: [path] } });

const deletedAccount = (payload: unknown): unknown => {
  if (!isDeletion(payload)) return undefined;
  const { access, deletion, deletions, files } = window.ownmcpShell;
  deletions.push(payload);
  const { account } = payload;
  const found = access.accounts.find(({ selector }) => selector === account);
  if (found === undefined) return "kept" in deletion && deletion.kept === true ? { account, ...deletion, files: null } : { refused: unknownAccount(account) };
  if (found.state !== "disconnected" && found.state !== "deleting") return refusedDeletion("This account is connected. Disconnect it before you delete its data.", "/account");
  if (files.choice === "keep" && payload.files === "delete") return refusedDeletion("OwnMCP has forgotten the files of this account.", "/files");
  if ("refused" in deletion) return deletion;
  const left = payload.files === "delete" ? (deletion.files ?? null) : null;
  const moveTo = (state: typeof deletion.state) => {
    const { access } = window.ownmcpShell;
    window.ownmcpShell.access = { ...access, accounts: access.accounts.flatMap((other) => (other.selector !== account ? [other] : state === "erased" ? [] : [{ ...other, state }])) };
  };
  const kept = deletion.kept ?? false;
  const emptied = payload.files === "delete" && (files.files > (left?.files ?? 0) || files.others === "some");
  const isUntouched = deletion.classes.length > 0 && deletion.classes.every((part) => part.result === "held" && part.cause === "rotationOpen");
  const ofFiles: ClassResult = isUntouched ? { name: "file", result: "held", cause: "rotationOpen" } : left !== null ? { name: "file", result: "held", cause: "fileError" } : { name: "file", result: "erased", ...(kept || (payload.files === "keep" && files.others === "some") ? { folder: files.folder } : emptied ? { emptied: files.folder } : {}) };
  if (!isUntouched) window.ownmcpShell.files = { ...files, files: left?.files ?? 0, bytes: left?.bytes ?? 0, choice: deletion.state === "deleting" ? payload.files : null, deletion: left };
  const tag = "account delete";
  const isHeld = window.ownmcpShell.holding.includes(tag);
  if (isHeld) moveTo("deleting");
  return { later: (answer: () => void) => {
      if (isHeld) held = [...held, { tag, send: answer }];
      else answer();
    }, answer: () => {
      moveTo(deletion.state);
      return { account, ...deletion, classes: [...deletion.classes, ofFiles], files: left, kept };
    } } satisfies Later;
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

const isLost = (store: Store): store is Store & { readonly state: "missing" | "key_missing" | "key_malformed" | "unreadable" } => store.state !== "ready" && store.state !== "locked" && store.state !== "unknown";

const renewedStores = (payload: unknown): unknown => {
  const { renewal, renewals, usedLimits } = window.ownmcpShell;
  const chosen: unknown = channelOf(payload, "store");
  if (typeof chosen === "string") {
    renewals.push(chosen);
    if (renewal !== null) return { refused: renewal };
    window.ownmcpShell.stores = window.ownmcpShell.stores.map((held) => (held.store === chosen ? { ...held, state: "ready", canRenew: false, renewedAt: new Date(Date.now()).toISOString() } : held));
  }
  const missing = window.ownmcpShell.stores.filter(isLost).map(({ store, state, restartFirst, canRenew }) => ({ store, state, restartFirst, canRenew, file: `/data/${store}`, lost: [] }));
  return { renewed: window.ownmcpShell.stores.find(({ store }) => store === chosen)?.store ?? null, missing, usedLimits } satisfies typeof StorageRenewal.Encoded;
};

const restored = (payload: unknown): unknown => {
  const { activity } = window.ownmcpShell;
  const [account, reverses, expected] = [String(channelOf(payload, "account")), channelOf(payload, "reverses"), channelOf(payload, "expectedRevision")];
  window.ownmcpShell.activity = { ...activity, restores: [...activity.restores, payload] };
  const refusal = activity.refused["restore"];
  if (refusal !== undefined) return { refused: refusal };
  const changes = activity.changes[account] ?? [];
  const source = changes.find(({ change }) => change === reverses);
  if (source === undefined || source.history !== "retained" || !source.isHead || source.after !== expected) return { refused: { _tag: "SettingsConflict", read: "limit show" } };
  const next = { ...source, change: `restore of ${source.change}`, action: "restore", before: source.after, after: `${source.after}+`, at: new Date().toISOString(), by: { kind: "owner" }, reverses: source.change, values: { before: source.values.after, after: source.values.before } } as (typeof changes)[number];
  window.ownmcpShell.activity = { ...window.ownmcpShell.activity, changes: { ...activity.changes, [account]: [next, ...changes.map((change) => (change === source ? { ...change, isHead: false } : change))] } };
  return { status: "unchanged", revision: `${source.after}+` };
};

const pageAfter = <Item>(items: ReadonlyArray<Item>, idOf: (item: Item) => string, payload: unknown): { readonly page: ReadonlyArray<Item>; readonly cursor: string | null } | { readonly refused: CatalogError } => {
  const [cursor, limit]: readonly [unknown, unknown] = [channelOf(payload, "cursor"), channelOf(payload, "limit")];
  const start = cursor === undefined ? 0 : items.findIndex((item) => idOf(item) === cursor) + 1;
  if (cursor !== undefined && start === 0) return { refused: { _tag: "CursorExpired" } };
  const page = items.slice(start, start + (typeof limit === "number" ? limit : 20));
  const last = page.at(-1);
  return { page, cursor: last === undefined || start + page.length === items.length ? null : idOf(last) };
};

const namedRegistrations = () => {
  const { registrations, registrationsUnread } = window.ownmcpShell;
  return registrationsUnread === null ? { registrations: registrations.map(({ issuer, clientId, name }) => ({ issuer, clientId, name })) } : {};
};

const listedActivity = (tag: "activity writes" | "activity list" | "activity device", payload: unknown): unknown => {
  const { writes, changes, device, journalSince, refused } = window.ownmcpShell.activity;
  const refusal = refused[channelOf(payload, "cursor") === undefined ? tag : `${tag} further`] ?? refused[tag];
  if (refusal !== undefined) return { refused: refusal };
  if (tag === "activity device") return { attempts: device, ...namedRegistrations() };
  if (tag === "activity writes") {
    const only = channelOf(payload, "account");
    if (only !== undefined && !window.ownmcpShell.access.accounts.some(({ selector }) => selector === only) && !writes.some(({ account }) => account === only)) return { refused: unknownAccount(String(only)) };
    const read = pageAfter(writes.filter(({ account }) => only === undefined || account === only), ({ attemptId }) => attemptId, payload);
    return "refused" in read ? read : { writes: read.page, cursor: read.cursor, ...namedRegistrations(), ...(journalSince === null ? {} : { journalSince }) };
  }
  const read = pageAfter(changes[String(channelOf(payload, "account"))] ?? [], ({ change }) => change, payload);
  return "refused" in read ? read : { changes: read.page, cursor: read.cursor };
};

const turnedRoute = (payload: unknown): unknown => {
  const { route, routeTurns } = window.ownmcpShell;
  routeTurns.push(payload);
  const { turned } = route;
  if (turned === null || "refused" in turned) return turned ?? route.shown;
  window.ownmcpShell.route = { ...route, shown: turned };
  return turned;
};

let revisions = 1;
let attempts = 0;

const changedSettings = (payload: unknown): unknown => {
  const { settings, settingRefusal } = window.ownmcpShell;
  window.ownmcpShell.settingChanges.push(payload);
  if (settingRefusal !== null) return { refused: settingRefusal };
  return (window.ownmcpShell.settings = Object.assign({}, settings, payload));
};

const answerOf = (tag: string, payload: unknown): unknown => {
  const access = window.ownmcpShell.access;
  switch (tag) {
    case "settings show":
      return window.ownmcpShell.settings;
    case "settings set":
      return changedSettings(payload);
    case "client access": {
      const row = rowOf(access, channelOf(payload, "principal"));
      return row === undefined ? { refused: unknownProfile } : { grant: row.grant, revision: row.revision };
    }
    case "catalog list":
      return { tools: desktopView().shown };
    case "catalog call":
      return called(payload);
    case "attempt show":
      return shownAttempt(payload);
    case "storage show": {
      const { unread } = window.ownmcpShell.storage;
      return unread === null ? shownStorage() : { refused: unread };
    }
    case "storage reclaim":
      return reclaimed(payload);
    case "client list":
      return listedClients(payload);
    case "client remove":
      return removedNow(payload);
    case "client detect":
      return { clients: window.ownmcpShell.found };
    case "client setup":
      return { clients: window.ownmcpShell.setup, relay: "not_configured" };
    case "client connect":
      return connectedNow(payload);
    case "client undo":
      return undoneNow(payload);
    case "account list":
      return window.ownmcpShell.accountsFailing === null ? { accounts: access.accounts.map((held) => ({ ...held, executionPlacement: "device", integrationInstalled: Object.hasOwn(access.integrations, held.integration) })), ...(runningSignIns().length === 0 ? {} : { attempts: runningSignIns() }) } : { refused: window.ownmcpShell.accountsFailing };
    case "account connect":
      return connecting(payload);
    case "integration list":
      return {
        integrations: Object.entries(access.integrations)
          .filter(([integration]) => !window.ownmcpShell.unreadableSites.includes(integration))
          .map(([integration, { label, logo, auth = "browserSession" }]) => {
            const newerVersion = window.ownmcpShell.newerVersions[integration];
            return { integration, label, logo, auth, ...(newerVersion === undefined ? {} : { newerVersion }) };
          }),
      };
    case "account resume":
      return switched(channelOf(payload, "account"), window.ownmcpShell.resume, window.ownmcpShell.resumes);
    case "account pause":
      return switched(channelOf(payload, "account"), window.ownmcpShell.pause, window.ownmcpShell.pauses);
    case "account disconnect":
      return switched(channelOf(payload, "account"), window.ownmcpShell.disconnect, window.ownmcpShell.disconnects);
    case "activity writes":
    case "activity list":
    case "activity device":
      return listedActivity(tag, payload);
    case "tailscale show": {
      const { shown, unread } = window.ownmcpShell.route;
      return unread === null ? shown : { refused: unread };
    }
    case "tailscale route":
      return turnedRoute(payload);
    case "limit show":
      return shownLimits(channelOf(payload, "account"));
    case "limit set":
      return channelOf(payload, "reverses") === undefined ? setLimit(payload) : restored(payload);
    case "schedule show":
      return shownSchedule(channelOf(payload, "account"));
    case "schedule set":
    case "schedule off":
      if (channelOf(payload, "reverses") !== undefined) return restored(payload);
      return isScheduleChange(payload) ? changeSchedule({ action: tag, ...payload }) : undefined;
    case "status show": {
      const { startFresh, registry } = window.ownmcpShell;
      return { version: "0.1.0", ...(registry === null ? {} : { registry }), ...(startFresh === null ? {} : { guides: { startFresh } }) };
    }
    case "integration refresh":
      return window.ownmcpShell.registry ?? { integrations: [] };
    case "storage check":
      return { stores: window.ownmcpShell.stores };
    case "storage renew":
      return renewedStores(payload);
    case "account files": {
      const { files, filesFailing } = window.ownmcpShell;
      return filesFailing === null ? { account: channelOf(payload, "account"), ...files } : { refused: filesFailing };
    }
    case "account open-folder":
      window.ownmcpShell.folderRequests.push(payload);
      return window.ownmcpShell.folder;
    case "account delete":
      return deletedAccount(payload);
    case "capture delete": {
      const { recorded } = window.ownmcpShell;
      return "refused" in recorded ? recorded : { deletion: null, owners: recorded };
    }
    case "integration actions": {
      const integration: unknown = channelOf(payload, "integration");
      if (typeof integration !== "string") return undefined;
      const offering = window.ownmcpShell.unreadableSites.includes(integration) ? undefined : access.integrations[integration];
      return offering === undefined ? { refused: unknownIntegration(integration) } : { integration, label: offering.label, logo: offering.logo, actions: offering.actions };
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
      const { principal } = payload.grant;
      switch (principal.entry) {
        case "stdio":
          if (window.ownmcpShell.grants[principal.profile] === undefined) window.ownmcpShell.access = { ...access, ...saved };
          else window.ownmcpShell.grants = { ...window.ownmcpShell.grants, [principal.profile]: payload.grant };
          return saved;
        case "desktop":
          window.ownmcpShell.access = { ...access, desktop: saved };
          return saved;
        case "tailscale":
          window.ownmcpShell.grants = { ...window.ownmcpShell.grants, [principal.clientId]: payload.grant };
          return saved;
        default:
          return principal satisfies never;
      }
    }
    default:
      return answers[tag];
  }
};

const wholeList = "whole client list";

const phases = new Map<number, Listener>();
let subscribed = 0;
let snapshot: EngineState = { phase: "starting", since: Date.now(), episode: 0, version: "0.1.0" };
let held: ReadonlyArray<{ readonly tag: string; readonly send: () => void }> = [];
const restarts: Restart[] = [];
const updateListeners = new Map<number, Listener>();
let updates: Updates = { installed: "0.1.0", overdue: null, update: { kind: "none" } };

const showUpdates = (state: Updates) => {
  updates = state;
  for (const listener of updateListeners.values()) listener.onmessage(state);
};

const askForUpdate = (call: "install" | "retry", from: readonly Update["kind"][], to: "installing" | "downloading") => {
  window.ownmcpShell.updateCalls.push(call);
  if (window.ownmcpShell.updateAnswer === "refuses") return Promise.reject({ refused: "unavailable" });
  if (window.ownmcpShell.updateAnswer === "waits") return new Promise(() => {});
  const { update } = updates;
  if (update.kind !== "none" && from.includes(update.kind)) showUpdates({ ...updates, update: { kind: to, version: update.version } });
  return null;
};
const connections = new Map<number, Listener>();
let opened = 0;
let refused = 0;

const cutConnections = () => {
  for (const [id, listener] of connections) {
    connections.delete(id);
    listener.onmessage(new ArrayBuffer(0));
  }
};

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
      const answered = typeof settled === "object" && settled !== null && "refused" in settled ? { _tag: "Failure", cause: [{ _tag: "Fail", error: settled.refused }] } : { _tag: "Success", value: settled };
      answer({ _tag: "Exit", requestId: id, exit: window.ownmcpShell.interrupting.includes(tag) ? interrupt : answered });
    };
    if (isLater(value)) {
      value.later(send);
      continue;
    }
    const read = tag === "client list" && channelOf("payload" in request ? request.payload : undefined, "profilesOnly") !== true ? wholeList : tag;
    if (window.ownmcpShell.holding.includes(read)) held = [...held, { tag: read, send }];
    else send();
  }
};

window.ownmcpShell = {
  answering: false,
  holding: [],
  links: [],
  access: { grant: { principal: { entry: "stdio", profile: "" }, selection: { kind: "allAccounts", defaultLevel: "readWrite" }, newTools: "level", known: [], entries: [] }, revision: "r1", desktop: null, accounts: [], integrations: {} },
  tools: [],
  results: {},
  profiles: [],
  registrations: [],
  registrationsUnread: null,
  keptRegistrations: {},
  found: [],
  setup: [],
  connects: { refused: { _tag: "NameInUse" } },
  undoes: { state: "already_absent", destination: "/home/alex/.claude.json" },
  grants: {},
  unreadableGrants: [],
  interrupting: [],
  storage: { shown: null, unread: null, keeps: {}, refusals: {} },
  failing: null,
  settling: null,
  accountsFailing: null,
  unreadableSites: [],
  newerVersions: {},
  whyAbsent: { _tag: "RecipeRemoved" },
  resume: { state: "active" },
  pause: { state: "paused" },
  disconnect: { state: "disconnected" },
  limits: {
    rows: [
      { key: "class", name: "message", label: "Messages", window: "utcDay", configured: { limit: 20, revision: "message.1" }, maximum: 50 },
      { key: "class", name: "invite", label: "Connection requests", window: "utcWeek", configured: { limit: 100, revision: "invite.1" }, maximum: 200 },
      { key: "route", name: "send", label: "Sending", window: "minute", configured: { limit: 6, revision: "send.1" }, maximum: 6 },
      { key: "day", name: null, label: null, window: "day", configured: { limit: 2000, revision: "day.1" }, maximum: 2000 },
    ],
    unread: null,
    refused: null,
  },
  schedule: { on: true, rules: [], closedDates: [], revision: "schedule.0", from: "2026-12-24T09:30:00.000Z", unread: null, refused: null },
  ownLimits: {},
  ownSchedules: {},
  deletion: { state: "erased", classes: [{ name: "browser", result: "erased" }, { name: "mirror", result: "erased" }] },
  files: { folder: "/home/alex/OwnMCP/linkedin-1", files: 0, bytes: 0, others: "none", choice: null, deletion: null },
  filesFailing: null,
  folder: { result: "opened" },
  recorded: [],
  stores: (["journal", "settings", "accounts", "account_list"] as const).map((store) => ({ store, state: "ready", restartFirst: false, canRenew: false, reason: null, renewedAt: null })),
  renewal: null,
  usedLimits: [],
  startFresh: null,
  registry: null,
  activity: { writes: [], changes: {}, device: [], journalSince: null, refused: {}, restores: [] },
  route: { shown: { on: false, state: "unmeasured", captive: "unchecked" }, unread: null, turned: null },
  refusing: null,
  settings: { autostart: true, updates: true },
  settingRefusal: null,
  settingChanges: [],
  signInRefusal: null,
  signInOpens: { state: "opening" },
  savingSignIn: false,
  followsWithin: 1_000,
  signIns: { starts: [], presents: [], cancels: [] },
  order: [],
  signInStartsElsewhere: (target) => startSignIn(target).attempt,
  moveSignIn: (move, attempt) => {
    const held = mockedSignIns.findLast((one) => attempt === undefined || one.attempt === attempt);
    if (held === undefined) throw new Error(attempt === undefined ? "No sign-in has started yet, so nothing can move." : `No sign-in has the attempt ${attempt}, so nothing can move.`);
    settleSignIn(held, move);
  },
  followedAttempts: () => mockedSignIns.flatMap(({ attempt, waiting }) => (waiting.length === 0 ? [] : [attempt])),
  runningAttempts: () => runningSignIns().map(({ attempt }) => attempt),
  restartEngine: () => {
    window.ownmcpShell.answering = false;
    mockedSignIns = [];
    snapshot = { ...snapshot, phase: "restarting", episode: snapshot.episode + 1 };
    for (const listener of phases.values()) listener.onmessage(snapshot);
    cutConnections();
  },
  cutConnections,
  saves: [],
  connectRequests: [],
  undoRequests: [],
  removals: [],
  opensClaude: true,
  opensPlaces: true,
  placesOpened: [],
  bundleCalls: [],
  resumes: [],
  pauses: [],
  disconnects: [],
  deletions: [],
  folderRequests: [],
  renewals: [],
  requests: [],
  calls: [],
  writes: [],
  looks: [],
  settles: (outcome) => {
    for (const [name, held] of journal) if (isOpen(held)) change(name, { ...held, outcome, ...(outcome === "committed" ? { asked: true } : {}) });
  },
  forgets: () => journal.clear(),
  losing: false,
  remembers: false,
  reclaims: [],
  routeTurns: [],
  limitSets: [],
  scheduleSets: [],
  phase: (state) => {
    snapshot = state;
    for (const listener of phases.values()) listener.onmessage(state);
  },
  listeners: () => phases.size,
  updates: showUpdates,
  updateCalls: [],
  updateAnswer: "moves",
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
    case "updates": {
      const listener = listenerOf(payload);
      if (listener === undefined) return 0;
      listener.onmessage(updates);
      subscribed += 1;
      updateListeners.set(subscribed, listener);
      return subscribed;
    }
    case "updates_close":
      updateListeners.delete(Number(channelOf(payload, "id")));
      return null;
    case "update_install":
      return askForUpdate("install", ["ready"], "installing");
    case "update_retry":
      return askForUpdate("retry", ["failed", "notInstalled"], "downloading");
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
    case "claude_open":
    case "claude_show":
      window.ownmcpShell.bundleCalls.push(command);
      return window.ownmcpShell.opensClaude;
    case "place_open":
      window.ownmcpShell.placesOpened.push((payload as { readonly place: string }).place);
      if (!window.ownmcpShell.holding.includes(command)) return window.ownmcpShell.opensPlaces;
      return new Promise<boolean>((resolve) => {
        held = [...held, { tag: command, send: () => resolve(window.ownmcpShell.opensPlaces) }];
      });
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
      const id = opened;
      if (!window.ownmcpShell.holding.includes(command)) return id;
      return new Promise<number>((resolve) => {
        held = [...held, { tag: command, send: () => resolve(id) }];
      });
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
