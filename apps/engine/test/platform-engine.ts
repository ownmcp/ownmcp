import type { Face } from "@ownmcp.dev/contracts/device-activity";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { BunServices } from "@effect/platform-bun";
import { type ActionName, actions, type Input } from "@ownmcp.dev/actions/registry";
import { type Grant, GrantAccess } from "@ownmcp.dev/contracts/grant";
import { firstConnection } from "@ownmcp.dev/core/account";
import { ceilings } from "@ownmcp.dev/core/dispatcher";
import { type Executor, type ExecutorLease, type LeaseCheck, type SessionReply, type SessionRequest, SessionUnavailable } from "@ownmcp.dev/core/executor";
import { type Journal, makeJournal } from "@ownmcp.dev/core/journal";
import { compileRecipe } from "@ownmcp.dev/core/recipe";
import { type CompiledRecipe, validateRecipe } from "@ownmcp.dev/format/document";
import { Carrier } from "@ownmcp.dev/mirror/carrier";
import { type CredentialRef, Credentials, unavailable } from "@ownmcp.dev/mirror/credential";
import type { LockCause } from "@ownmcp.dev/mirror/gate";
import type { Observation } from "@ownmcp.dev/mirror/mirror";
import { Unicode } from "@ownmcp.dev/mirror/unicode";
import { fencePreface, newFenceToken, preface } from "@ownmcp.dev/protocol/interface";
import { Cause, Clock, Context, Duration, Effect, Exit, Fiber, Layer, Logger, Option, PubSub, Result, Schema, SubscriptionRef } from "effect";
import { Reactivity } from "effect/reactivity";
import { AccountRegistry, AccountSource, type Enrolled, type Integration, type Known, Recipes, unreadRegistry } from "../src/accounts.ts";
import { Candidates, layerCandidates } from "../src/candidates.ts";
import { controlFrame, controlTags, FeedUpdatesOnStdio } from "../src/control-link.ts";
import { type MirrorPlace, type RouteDriver, type Stores, stores } from "../src/daemon.ts";
import { mirrorLayout } from "../src/mirror-layout.ts";
import { AccountLease } from "../src/dispatch.ts";
import { type Enrolment, fencedDaemon } from "../src/engine.ts";
import { type Endpoint, pipeOf, socketIn } from "../src/endpoint.ts";
import { keepMemoryOutOfDumps } from "../src/linux/memory-dumps.ts";
import { type Instrument, layerChromeLease, programless, type SignIn } from "../src/lease.ts";
import { bindAppChrome } from "../../../packages/browser/executor.ts";
import type { PageRequest } from "../../../packages/browser/page.ts";
import type { ProcessTable } from "../../../packages/browser/profile.ts";
import { type Event, type Generation, stopSteps } from "../../../packages/browser/supervisor.ts";
import { isPageOf, pageDouble } from "../../../packages/browser/test/page-double.ts";
import { FenceStore, journalFile, layerPlatform, settingsFile } from "../src/platform.ts";
import type { RecipeFollower } from "../src/recipe-changes.ts";
import { makeRecipes } from "../src/recipes.ts";
import { boundsIn, type Stores as SettingStores } from "../src/settings.ts";
import { makeLimitStore } from "@ownmcp.dev/core/limit-store";
import { Rule, Schedule } from "@ownmcp.dev/core/schedule";
import { makeScheduleStore } from "@ownmcp.dev/core/schedule-store";
import { callerOver } from "../src/rpc.ts";
import { SessionTransport } from "../src/session.ts";
import { ShellControl, SupervisorChannel, supervisorChannelOver } from "../src/supervised.ts";
import { productToolbox } from "../src/product.ts";
import { connect, Transport } from "../src/transport.ts";
import { recipeSource } from "../../../fixtures/site/ports.ts";
import { type AccountId, makeState, pageSizes } from "../../../fixtures/site/state.ts";
import { sealed } from "../../../packages/core/test/journal-store.ts";
import { currentUserSid } from "../src/windows/pipe.ts";
import { fileCredentials, keyFile, nativeCarrier, servicesAt, unicode } from "./mirror-start.ts";
import { ownPipe, ownRuntime, withOwnEndpoint } from "./own-endpoint.ts";
import { installationAt, stdioAt } from "./stdio-arguments.ts";

export type Connection = Parameters<Carrier["Service"]["close"]>[0];

type Statement = Parameters<Carrier["Service"]["all"]>[0];

export type CommitFailure = "before" | "after";

export interface FixtureOptions {
  readonly credentials?: Credentials["Service"];
  readonly unavailable?: (ref: CredentialRef) => boolean;
  readonly cause?: LockCause;
  readonly journalLookup?: Effect.Effect<void>;
  readonly afterOpen?: (file: string, connection: Connection) => void;
  readonly unicode?: Layer.Layer<Unicode, unknown>;
  readonly commit?: (file: string) => CommitFailure | undefined;
  readonly executed?: (file: string, statement: string) => void;
  readonly beforePut?: Effect.Effect<void>;
  readonly carrier?: Carrier["Service"];
}

export const cacheRow = (id: string, body: string, fenceEpoch: number, kind = "message"): Observation => ({
  kind,
  id,
  scope: kind,
  retention: { class: "cache", maxAgeMs: 3_600_000 },
  readAt: Date.now(),
  attribution: { author: null },
  body,
  revision: 1,
  fenceEpoch,
});

export const platformAt = (root: string, options: FixtureOptions = {}) => {
  const native = options.carrier ?? nativeCarrier;
  const opens = new Map<string, number>();
  let keyCreations = 0;
  const createdKeys: Array<string> = [];
  let keyLookups = 0;
  const files = new Map<Connection, string>();
  const statements = new Map<Statement, { readonly file: string; readonly text: string }>();
  const opened = (file: string, connection: Connection) => {
    opens.set(file, (opens.get(file) ?? 0) + 1);
    files.set(connection, file);
    options.afterOpen?.(file, connection);
    return connection;
  };
  const executed = <A>(statement: Statement, run: () => A) => {
    const known = statements.get(statement);
    if (known === undefined) return run();
    options.executed?.(known.file, known.text);
    const failure = known.text === "COMMIT" ? options.commit?.(known.file) : undefined;
    if (failure === "before") throw new Error("The fixture carrier failed before the COMMIT ran.");
    const result = run();
    if (failure === "after") throw new Error("The fixture carrier lost the result of the COMMIT.");
    return result;
  };
  const carrier: Carrier["Service"] = {
    ...native,
    openExisting: (file, key) => opened(file, native.openExisting(file, key)),
    create: (file, key) => opened(file, native.create(file, key)),
    prepare: (connection, text) => {
      const statement = native.prepare(connection, text);
      const file = files.get(connection);
      if (file !== undefined) statements.set(statement, { file, text });
      return statement;
    },
    run: (statement, params) => executed(statement, () => native.run(statement, params)),
    all: (statement, params) => executed(statement, () => native.all(statement, params)),
    values: (statement, params) => executed(statement, () => native.values(statement, params)),
  };
  const base = options.credentials ?? fileCredentials(root);
  const refused = (ref: CredentialRef) => options.unavailable?.(ref) === true;
  const credentials = Credentials.of({
    ...base,
    lookup: (ref) =>
      Effect.andThen(
        ref.purpose === "journal" && ref.account === "dispatch" ? (options.journalLookup ?? Effect.void) : Effect.void,
        Effect.suspend(() => {
          keyLookups++;
          return refused(ref) ? Effect.succeed(unavailable(options.cause ?? "Denied")) : base.lookup(ref);
        }),
      ),
    create: (ref, key) =>
      Effect.suspend(() => {
        keyCreations++;
        createdKeys.push(`${ref.purpose}/${ref.account}`);
        return refused(ref) ? Effect.succeed(unavailable(options.cause ?? "Denied")) : base.create(ref, key);
      }),
  });
  const builds = { carrier: 0, credentials: 0 };
  const journalServices = Layer.mergeAll(
    Layer.effect(Carrier)(Effect.sync(() => ((builds.carrier += 1), carrier))),
    Layer.effect(Credentials)(Effect.sync(() => ((builds.credentials += 1), credentials))),
    Reactivity.layer,
  );
  const { beforePut } = options;
  const held: Stores =
    beforePut === undefined
      ? stores
      : {
          ...stores,
          mirror: (pathOf, growth, fence) => (key) =>
            Effect.map(stores.mirror(pathOf, growth, fence)(key), (lifetime) => ({ ...lifetime, mirror: { ...lifetime.mirror, put: (row: Observation) => Effect.andThen(beforePut, lifetime.mirror.put(row)) } })),
        };
  const place: MirrorPlace = { installation: root, stores: held, journalServices, unicode: options.unicode ?? Layer.succeed(Unicode)(unicode) };
  return {
    place,
    platform: layerPlatform(place),
    builds: () => ({ ...builds }),
    opens: (file?: string) => (file === undefined ? [...opens.values()].reduce((total, count) => total + count, 0) : (opens.get(file) ?? 0)),
    keyCreations: () => keyCreations,
    createdKeys: () => [...createdKeys],
    keyLookups: () => keyLookups,
  };
};

export const storeRows = (root: string, account: string, statement: string) => {
  const connection = nativeCarrier.openExisting(mirrorLayout(root).fileOf(account, "g1"), new Uint8Array(readFileSync(keyFile(root, { purpose: "mirror", account, generation: "g1" }))));
  try {
    const prepared = nativeCarrier.prepare(connection, statement);
    try {
      return nativeCarrier.values(prepared);
    } finally {
      nativeCarrier.finalize(prepared);
    }
  } finally {
    nativeCarrier.close(connection);
  }
};

const lockFile = (root: string, file: string, ref: CredentialRef) => {
  const connection = nativeCarrier.openExisting(file, new Uint8Array(readFileSync(keyFile(root, ref))));
  const statement = (text: string) => {
    const prepared = nativeCarrier.prepare(connection, text);
    try {
      nativeCarrier.run(prepared);
    } finally {
      nativeCarrier.finalize(prepared);
    }
  };
  statement("BEGIN IMMEDIATE");
  return () => {
    statement("ROLLBACK");
    nativeCarrier.close(connection);
  };
};

export const lockStore = (root: string, account: string) => lockFile(root, mirrorLayout(root).fileOf(account, "g1"), { purpose: "mirror", account, generation: "g1" });

export const lockSettings = (root: string) => lockFile(root, settingsFile(root), { purpose: "journal", account: "settings", generation: "0" });

const child = path.join(import.meta.dir, "mirror-start-child.ts");

export const seedAccounts = async (root: string, accounts: ReadonlyArray<string> = ["a", "b"]) => {
  const spawned = Bun.spawn([process.execPath, child, root, "seed", accounts.join(",")], { stdout: "pipe", stderr: "pipe" });
  const [stderr, code] = await Promise.all([new Response(spawned.stderr).text(), spawned.exited]);
  if (code !== 0) throw new Error(`The seed exited ${code}: ${stderr}`);
};

export const withJournal = <A, E>(root: string, generation: "fresh" | "retained", use: (journal: Journal) => Effect.Effect<A, E>) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        mkdirSync(path.dirname(journalFile(root)), { recursive: true });
        return yield* use(makeJournal(yield* stores.journal(journalFile(root), existsSync(journalFile(root)) ? "retained" : generation), { sealed }));
      }),
    ).pipe(Effect.provide(servicesAt(root))),
  );

export const withSettings = <A, E>(root: string, use: (stores: SettingStores) => Effect.Effect<A, E>) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const sql = yield* stores.settings(settingsFile(root), "retained");
        return yield* use({ schedule: makeScheduleStore(sql, { rule: Rule, closedDates: Schedule.fields.closedDates }, { pairLimit: 32 }), limits: makeLimitStore(sql, { pairLimit: 32, boundsOf: boundsIn(fixtureRecipe.document.limits) }) });
      }),
    ).pipe(Effect.provide(servicesAt(root))),
  );

export const testEndpoint = (directory: string): Endpoint => (process.platform === "win32" ? pipeOf(`ownmcp-test-${crypto.randomUUID()}`, currentUserSid()) : socketIn(directory));

const shown = (part: unknown) => (part instanceof Error ? Cause.pretty(Cause.fail(part)) : String(part));

const lineOf = ({ message, cause }: Logger.Options<unknown>) => [...(Array.isArray(message) ? message : [message]).map(shown), ...(cause.reasons.length === 0 ? [] : [Cause.pretty(cause)])].join("\n");

export const runDaemon = (place: MirrorPlace, target: Endpoint, wait?: Duration.Duration, enrolment?: Enrolment, clock?: Clock.Clock, follow?: RecipeFollower, instead?: ShellControl, route?: RouteDriver, toolbox = productToolbox, daemonLayer: Layer.Layer<never> = Layer.empty) => {
  servesFrom(target, place.installation);
  const stdin = new TransformStream<Uint8Array, Uint8Array>();
  const logs: Array<string> = [];
  const announced = Promise.withResolvers<void>();
  const logger = Logger.layer([Logger.make((options) => void logs.push(lineOf(options)))]);
  const fiber = Effect.runFork(
    Effect.scoped(
      Effect.gen(function* () {
        const { channel, shell } = yield* supervisorChannelOver({ input: () => stdin.readable, output: async () => announced.resolve() });
        const served = fencedDaemon(toolbox, place, { target, daemonLayer, ...(wait === undefined ? {} : { wait }), ...(enrolment === undefined ? {} : { enrolment }), ...(follow === undefined ? {} : { follow }), ...(route === undefined ? {} : { route }) }).pipe(
          Effect.provideService(SupervisorChannel, channel),
          Effect.provideService(FeedUpdatesOnStdio, true),
          Effect.provideService(ShellControl, instead ?? shell),
          Effect.provide(Layer.mergeAll(Transport.layer, SessionTransport.native(1_000), logger)),
        );
        yield* served;
      }),
    ).pipe(Effect.provide(logger), (program) => (clock === undefined ? program : Effect.provideService(program, Clock.Clock, clock))),
  );
  const exit = Effect.runPromise(Fiber.await(fiber));
  announced.promise.catch(() => undefined);
  void exit.then((ended) => announced.reject(new Error(`The daemon ended before it listened: ${Exit.isFailure(ended) ? Cause.pretty(ended.cause) : "no failure"}\n${logs.join("\n")}`)));
  const stop = async () => {
    await stdin.writable.close();
    return exit;
  };
  const tell = async (line: string) => {
    const writer = stdin.writable.getWriter();
    await writer.write(new TextEncoder().encode(`${line}\n`));
    writer.releaseLock();
  };
  return { logs, announced: announced.promise, exit, stop, tell };
};

export const actionCall = <Name extends ActionName>(target: Endpoint, name: Name, input: Input<Name>, face?: Face) =>
  Effect.scoped(
    Effect.gen(function* () {
      const duplex = yield* connect(target);
      if (duplex === "absent") return yield* Effect.die(new Error("The daemon does not listen."));
      const call = yield* callerOver(duplex, actions, face);
      return yield* call(name, input);
    }),
  );

export const callAction = <Name extends ActionName>(target: Endpoint, name: Name, input: Input<Name>, face?: Face) => Effect.runPromise(actionCall(target, name, input, face));

export const fixtureRecipe = Result.getOrThrow(validateRecipe(new TextEncoder().encode(recipeSource("recipe"))));

export const fixtureLogo = readFileSync(path.join(import.meta.dir, "..", "..", "..", "fixtures", "site", "recipe", "icon.svg"), "utf8");

export const integration = "site";

const openText = recipeSource("open");

export const openRecipe = Result.getOrThrow(validateRecipe(new TextEncoder().encode(openText)));

export const openRecipeProbedAt = (probe: string) => Result.getOrThrow(validateRecipe(new TextEncoder().encode(openText.replace('"path": "/open/status"', `"path": ${JSON.stringify(probe)}`))));

export const openIntegration = "site-open";

export const grantOver = async (target: Endpoint, grant: Grant, present: ReadonlyArray<string> = []) => {
  const { revision } = Schema.decodeUnknownSync(GrantAccess)(await callAction(target, "client access", { principal: grant.principal }));
  const unheld = present.filter((account) => !grant.entries.some((entry) => entry.kind === "account" && entry.account === account && entry.integration === integration)).map((account) => ({ kind: "account" as const, account, integration }));
  const { selection } = grant;
  const exact: Grant = selection.kind === "allAccounts" ? { ...grant, entries: [...grant.entries, ...unheld.map((account) => ({ ...account, level: selection.defaultLevel, exceptions: [] }))] } : grant;
  return callAction(target, "client grant", { grant: exact, expectedRevision: revision, edit: { accepted: [], removed: selection.kind === "allAccounts" ? [] : unheld } });
};

export const registryOf = (accounts: ReadonlyArray<string>) =>
  Layer.succeed(AccountRegistry)({ ...unreadRegistry, known: Effect.succeed(accounts.map((account, at) => ({ account, integration, number: at + 1, placement: "device", held: firstConnection }))) });

export const enrolled = (account: string, paused = false): Enrolled => ({ account, integration, connection: 1, paused, bindings: [...fixtureRecipe.origins.keys()].map((origin) => ({ origin, subject: account })), folder: account });

export const enrolledOpen = (account: string): Enrolled => ({ account, integration: openIntegration, connection: 1, paused: false, bindings: [], folder: account });

export type Special = (request: SessionRequest) => SessionReply | undefined;

export const json = (status: number, body: unknown): SessionReply => ({ status, headers: {}, body: JSON.stringify(body) });

const conversationOf = (id: string, account: string) => ({
  id,
  title: `Pat and ${account}`,
  messages: [{ id: `${id}-m1`, text: "Message 1", sentAt: "2026-01-01T10:01:00.000Z", author: { id: "p-1", name: "Pat" }, direction: "in" }],
});

const segmentOf = (url: string) => new URL(url).pathname.split("/")[3] ?? "";

const isOpen = (operation: string) => operation in openRecipe.document.operations;

const probeOf = (request: SessionRequest) => {
  const { origin } = new URL(request.url);
  const open = isOpen(request.operation);
  const { probes } = Result.getOrThrow(compileRecipe(open ? openRecipe : fixtureRecipe, { account: request.account, device: "", generation: 0, subject: open ? undefined : request.account }));
  const probe = probes[origin];
  if (probe === undefined) throw new Error(`The fixture recipes declare no probe for ${origin}.`);
  return { origin, proof: probe, identity: open ? ({ _tag: "Anonymous" } as const) : ({ _tag: "Subject", subject: request.account } as const) };
};

const executorOver = (answer: (request: SessionRequest, isProof: boolean) => SessionReply): Executor => {
  const bound = (request: SessionRequest) =>
    Effect.gen(function* () {
      const { origin, proof, identity } = probeOf(request);
      const evaluated = (asked: PageRequest) =>
        Effect.sync(() => {
          if (!asked.send) return { result: { value: { kind: "ready" } } };
          const isOwn = isPageOf(request, asked);
          const { status, headers, body } = answer(isOwn ? request : proof.request(), !isOwn);
          return { result: { value: { kind: "reply", status, headers, body } } };
        });
      const generation = pageDouble({ origin, events: yield* PubSub.unbounded<Event>(), evaluated });
      return yield* bindAppChrome({ generation, current: Effect.succeedSome(generation), target: "t", targetType: "page", account: request.account, identity, origin, proof });
    });
  return {
    prepare: (request) => Effect.flatMap(bound(request), (chrome) => chrome.prepare(request)),
    read: (request) => Effect.flatMap(bound(request), (chrome) => chrome.read(request)),
    write: (request) => Effect.flatMap(bound(request), (chrome) => chrome.write(request)),
  };
};

export const fixtureSite = (special: Special = () => undefined) => {
  const sent: Array<SessionRequest> = [];
  let mutations = 0;
  const answer = (request: SessionRequest): SessionReply => {
    sent.push(request);
    if (request.operation === "sendMessage") mutations += 1;
    return reply(request);
  };
  const reply = (request: SessionRequest): SessionReply => {
    const given = special(request);
    if (given !== undefined) return given;
    switch (request.operation) {
      case "session":
        return json(200, { account: { id: request.account, name: request.account } });
      case "status":
        return json(200, { status: "open" });
      case "getConversation":
      case "liveConversation":
        return json(200, { account: request.account, conversation: conversationOf(segmentOf(request.url), request.account) });
      case "composeToken":
        return json(200, { account: request.account, token: "t-1" });
      case "sendMessage":
        return json(201, { account: request.account, conversationId: segmentOf(request.url), messageId: `${segmentOf(request.url)}-m${mutations + 1}`, token: "t-1" });
      default:
        return json(404, { error: "not-found" });
    }
  };
  const executor = executorOver((request, isProof) => (isProof ? reply(request) : answer(request)));
  return { executor, requests: () => sent.map(({ operation }) => operation), mutations: () => mutations };
};

const seededAccount = (account: string): AccountId | undefined => (account === "a" || account === "b" || account === "c" ? account : undefined);

export const seededSite = () => {
  const state = Effect.runSync(makeState);
  const conversationOf = (account: AccountId, id: string) => Option.getOrUndefined(Effect.runSync(state.conversation(account, id)));
  return fixtureSite((request) => {
    const account = seededAccount(request.account);
    if (account === undefined) return undefined;
    const url = new URL(request.url);
    const id = segmentOf(request.url);
    switch (request.operation) {
      case "listConversations": {
        const found = Effect.runSync(state.conversations(account));
        const size = Number(url.searchParams.get("limit") ?? pageSizes[account]);
        const start = Number(url.searchParams.get("cursor") ?? 0);
        const end = Math.min(start + size, found.length);
        const last = end === found.length;
        return json(200, { account: { id: account }, items: found.slice(start, end).map(({ id, title }) => ({ id, title })), next: last ? null : String(end), end: last, epoch: 1 });
      }
      case "listMessages": {
        const messages = Effect.runSync(state.messages(account, id));
        const after = url.searchParams.get("after");
        const start = after === null ? 0 : messages.findIndex((message) => message.id === after) + 1;
        const end = Math.min(start + pageSizes[account], messages.length);
        const last = end === messages.length;
        return json(200, { account, messages: messages.slice(start, end), next: last ? null : `messages?after=${encodeURIComponent(messages[end - 1]?.id ?? "")}`, end: last });
      }
      case "getConversation": {
        const conversation = conversationOf(account, id);
        return conversation === undefined ? undefined : json(200, { account, conversation: { id: conversation.id, title: conversation.title, messages: conversation.messages } });
      }
      case "sendMessage": {
        const conversation = conversationOf(account, id);
        const { text } = JSON.parse(request.body ?? "{}");
        if (conversation === undefined || typeof text !== "string") return undefined;
        const outcome = Effect.runSync(state.write("send", account, conversation, text, "t-1"));
        return "receipt" in outcome ? json(201, outcome.receipt) : undefined;
      }
      case "readReceipt": {
        const receipt = Option.getOrUndefined(Effect.runSync(state.receipt(account, new URL(request.url).pathname.split("/").at(-1) ?? "")));
        return receipt === undefined ? undefined : json(200, receipt);
      }
      default:
        return undefined;
    }
  });
};

export const scriptedLease = (acquire: (account: string, check: LeaseCheck) => ReturnType<ExecutorLease["Service"]["acquire"]>) => {
  const acquired: Array<string> = [];
  const lease: AccountLease["Service"] = {
    leaseOf: (account) => ({ acquire: (_, check) => Effect.andThen(Effect.sync(() => acquired.push(account)), acquire(account, check)) }),
    window: (account) => Effect.fail(new SessionUnavailable({ account })),
    recording: (account) => Effect.fail(new SessionUnavailable({ account })),
    siteRecording: ({ origin }) => Effect.fail(new SessionUnavailable({ account: origin })),
    identify: (account) => Effect.fail(new SessionUnavailable({ account })),
    forget: (account) => Effect.fail(new SessionUnavailable({ account })),
    rest: () => Effect.void,
    retire: () => Effect.void,
    renew: (_, change) => Effect.sync(() => change?.()),
    fork: (_, work) => Effect.forkDetach(work),
  };
  return { lease, acquired: () => [...acquired] };
};

export type Source = SubscriptionRef.SubscriptionRef<ReadonlyArray<Enrolled>>;

export const sourceWith = (accounts: ReadonlyArray<Enrolled>): Source => Effect.runSync(SubscriptionRef.make(accounts));

export const fixtureRecipes: ReadonlyMap<string, CompiledRecipe> = new Map([
  [integration, fixtureRecipe],
  [openIntegration, openRecipe],
]);

const knownOf = ({ account, integration, paused }: Enrolled, at: number): Known => ({ account, integration, number: at + 1, placement: "device", state: paused ? "paused" : "active" });

export const recipesFrom = (held: ReadonlyMap<string, CompiledRecipe>) =>
  Layer.effect(Recipes)(
    Effect.map(makeRecipes, (recipes) => {
      const changed = new Map<string, CompiledRecipe | undefined>();
      const heldBy = (named: string) => (changed.has(named) ? changed.get(named) : held.get(named));
      for (const [named, recipe] of held) recipes.install(named, { recipe, logo: fixtureLogo });
      return {
        ...recipes,
        ids: () => [...new Set([...held.keys(), ...changed.keys()])].filter((named) => heldBy(named) !== undefined),
        of: (named: string) => Option.fromUndefinedOr(heldBy(named)),
        logoOf: (named: string) => (heldBy(named) === undefined ? Option.none() : Option.some(fixtureLogo)),
        install: (named: string, next: Integration) => {
          recipes.install(named, next);
          changed.set(named, next.recipe);
        },
        withdraw: (withdrawn: ReadonlyArray<CompiledRecipe>) => {
          recipes.withdraw(withdrawn);
          for (const [named, recipe] of [...held, ...changed]) if (recipe !== undefined && heldBy(named) === recipe && withdrawn.includes(recipe)) changed.set(named, undefined);
        },
      };
    }),
  );

const sourceOf = (accounts: Source, recipes = fixtureRecipes) =>
  Layer.mergeAll(
    Layer.succeed(AccountSource)({ device: "device-1", known: Effect.map(SubscriptionRef.get(accounts), (held) => held.map(knownOf)), current: SubscriptionRef.get(accounts), changes: SubscriptionRef.changes(accounts) }),
    recipesFrom(recipes),
  );

type Satisfied = Layer.Layer<Layer.Success<Enrolment>>;

export const enrolmentOf = (accounts: Source, lease: AccountLease["Service"], recipes = fixtureRecipes): Satisfied => Layer.merge(sourceOf(accounts, recipes), Layer.succeed(AccountLease)(lease));

export type SignedIn = { readonly origin: string; readonly subject: string; readonly status: unknown };

export type Created = { readonly targetId: string; readonly type: string; readonly url: string; readonly openerId?: string };

export type Watched = {
  readonly account: string;
  readonly pid: number;
  readonly chrome: Generation;
  readonly created: ReadonlyArray<Created>;
  readonly made: ReadonlyArray<string>;
  readonly empty: ReadonlyArray<string>;
  readonly closed: ReadonlyArray<string>;
  readonly stopped: boolean;
  readonly alone: boolean;
};

const Targets = Schema.Struct({ targetInfos: Schema.Array(Schema.Struct({ targetId: Schema.String, type: Schema.String })) });

const TargetCreated = Schema.Struct({ targetInfo: Schema.Struct({ targetId: Schema.String, type: Schema.String, url: Schema.String, openerId: Schema.optionalKey(Schema.String) }) });

const isTargetCreated = Schema.is(TargetCreated);

const isTarget = Schema.is(Schema.Struct({ targetId: Schema.String }));

const isSession = Schema.is(Schema.Struct({ sessionId: Schema.String }));

export const watching = (intercept: (account: string, chrome: Generation) => Generation["call"] = (_, chrome) => chrome.call) => {
  type Entry = Omit<Watched, "created" | "made" | "empty" | "closed" | "stopped"> & { readonly created: Array<Created>; readonly made: Array<string>; readonly closed: Array<string>; stopped: boolean };
  const watched: Array<Entry> = [];
  const empty = new Set<string>();
  const instrument: Instrument = (account, chrome) =>
    Effect.gen(function* () {
      const events = yield* chrome.events;
      const entry: Entry = { account, pid: chrome.pid, chrome, created: [], made: [], closed: [], stopped: false, alone: watched.every((earlier) => earlier.account !== account || earlier.stopped) };
      watched.push(entry);
      yield* Effect.forkDetach(Effect.andThen(chrome.stopped, Effect.sync(() => (entry.stopped = true))));
      yield* Effect.forkScoped(
        Effect.forever(
          Effect.map(PubSub.take(events), (event) => {
            if (event.method === "Target.targetCreated" && isTargetCreated(event.params)) entry.created.push(event.params.targetInfo);
          }),
        ),
      );
      yield* Effect.orDie(chrome.call("Target.setDiscoverTargets", { discover: true, filter: [{}] }));
      const targets = new Map<string, string>();
      const call = intercept(account, chrome);
      return {
        ...chrome,
        call: (method, params, sessionId, within) =>
          Effect.tap(call(method, params, sessionId, within), (reply) =>
            Effect.sync(() => {
              if (method === "Target.createTarget" && isTarget(reply)) entry.made.push(reply.targetId);
              if (method === "Target.attachToTarget" && isTarget(params) && isSession(reply)) targets.set(reply.sessionId, params.targetId);
              if (method === "Runtime.evaluate" && String(Reflect.get(params ?? {}, "expression")).includes(programless)) empty.add(targets.get(sessionId ?? "") ?? "");
              if (method === "Target.closeTarget" && isTarget(params)) entry.closed.push(params.targetId);
            }),
          ),
      };
    });
  return { instrument, watched: (): ReadonlyArray<Watched> => watched.map((entry) => ({ ...entry, created: entry.created.filter(({ targetId }) => !empty.has(targetId)), made: entry.made.filter((targetId) => !empty.has(targetId)), empty: entry.made.filter((targetId) => empty.has(targetId)), closed: entry.closed.filter((targetId) => !empty.has(targetId)) })) };
};

export const unexplainedPages = (generations: ReadonlyArray<Watched>, test: ReadonlyArray<string> = []) =>
  generations.flatMap(({ created, made }) => {
    const opened = new Set(test);
    for (const { targetId, openerId } of created) if (openerId !== undefined && opened.has(openerId)) opened.add(targetId);
    return created.filter(({ type, targetId }) => type === "page" && !made.includes(targetId) && !opened.has(targetId));
  });

export const pagesIn = ({ chrome }: Watched) =>
  Effect.runPromise(
    Effect.map(Effect.flatMap(chrome.call("Target.getTargets", { filter: [{}] }), Schema.decodeUnknownEffect(Targets)), ({ targetInfos }) => targetInfos.flatMap(({ type, targetId }) => (type === "page" ? [targetId] : []))),
  );

const Attached = Schema.Struct({ sessionId: Schema.String });

const Drawn = Schema.Struct({ origin: Schema.String, visibility: Schema.String, focus: Schema.Boolean, webdriver: Schema.Boolean, sized: Schema.Boolean, frame: Schema.Boolean });

const windowed = process.platform === "darwin" ? "true" : "outerHeight > innerHeight";

const drawing = `(async () => ({
  origin: location.origin,
  visibility: document.visibilityState,
  focus: document.hasFocus(),
  webdriver: navigator.webdriver,
  sized: [innerWidth, innerHeight, outerWidth, outerHeight].every((size) => size > 0) && ${windowed},
  frame: await new Promise((resolve) => { requestAnimationFrame(() => resolve(true)); setTimeout(() => resolve(false), 1500); }),
}))()`;

export const drawn = (origin: string): typeof Drawn.Type => ({ origin, visibility: "visible", focus: true, webdriver: false, sized: true, frame: true });

export const evaluatedIn = <A>({ chrome, made, closed }: Watched, expression: string, value: Schema.Codec<A>) =>
  Effect.runPromise(
    Effect.forEach(made.filter((targetId) => !closed.includes(targetId)), (targetId) =>
      Effect.gen(function* () {
        const { sessionId } = yield* Effect.flatMap(chrome.call("Target.attachToTarget", { targetId, flatten: true }), Schema.decodeUnknownEffect(Attached));
        const { result } = yield* Effect.flatMap(chrome.call("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true, userGesture: true }, sessionId), Schema.decodeUnknownEffect(Schema.Struct({ result: Schema.Struct({ value }) })));
        return result.value;
      }),
    ),
  );

export const documentsIn = (watched: Watched) => evaluatedIn(watched, drawing, Drawn);

export const layerFenceOpen = Layer.succeed(FenceStore)({ open: Effect.succeed(true), opened: Effect.void, use: () => Effect.fail({ _tag: "StoreLocked" }) });

const composedOr = <Id, Service>(service: Context.Service<Id, Service>, alone: Layer.Layer<Id>) =>
  Layer.unwrap(Effect.map(Effect.serviceOption(service), Option.match({ onNone: () => alone, onSome: (composed) => Layer.succeed(service)(composed) })));

const layerComposed = Layer.merge(composedOr(FenceStore, layerFenceOpen), composedOr(Candidates, layerCandidates));

export const chromeEnrolment = (root: string, accounts: Source, instrument?: Instrument, recipes = fixtureRecipes, hook?: SignIn, table?: ProcessTable, every?: Duration.Duration) => {
  const acquired: Array<string> = [];
  const signedIn: Array<SignedIn> = [];
  const leased = Promise.withResolvers<AccountLease["Service"]>();
  const sessionSignIn: SignIn = (tab) =>
    Effect.flatMap(tab.evaluate(`fetch("/session", { method: "POST", body: JSON.stringify({ account: ${JSON.stringify(tab.subject)} }) }).then((response) => response.status)`), (status) => {
      signedIn.push({ origin: tab.origin, subject: tab.subject, status });
      return status === 200 ? Effect.void : Effect.fail(new SessionUnavailable({ account: tab.subject }));
    });
  const counted = Layer.effect(AccountLease)(
    Effect.gen(function* () {
      const inner = yield* AccountLease;
      leased.resolve(inner);
      return { ...inner, leaseOf: (account: string) => ({ acquire: (origin, check) => Effect.andThen(Effect.sync(() => acquired.push(account)), inner.leaseOf(account).acquire(origin, check)) }) };
    }),
  );
  const enrolment: Satisfied = counted.pipe(Layer.provide(layerChromeLease(root, hook ?? sessionSignIn, table, instrument, every)), Layer.provideMerge(sourceOf(accounts, recipes)), Layer.provide(Layer.merge(BunServices.layer, layerComposed)));
  return { enrolment, acquired: () => [...acquired], signedIn: () => [...signedIn], lease: leased.promise };
};

const isObject = (value: Schema.Json | undefined): value is Schema.JsonObject => typeof value === "object" && value !== null && !Array.isArray(value);

export const errorClassOf = (reply: McpReply) => {
  const meta = reply.result?.["_meta"];
  const error = isObject(meta) ? meta["ownmcp/error"] : undefined;
  return isObject(error) ? error["class"] : undefined;
};

const mcpMeta = { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientInfo": { name: "test", version: "1.0.0" } };

export type McpReply = { readonly id: number; readonly result?: { readonly [key: string]: Schema.Json }; readonly error?: { readonly code: number; readonly message: string } };

const dataServedAt = new Map<string, string>();

export const servesFrom = (target: Endpoint, data: string) => void dataServedAt.set(target.path, data);

export const installationServedAt = (target: Endpoint) => {
  const data = dataServedAt.get(target.path);
  if (data === undefined) throw new Error(`No data directory is known for the engine on ${target.path}.`);
  return installationAt(data);
};

export const mcpAt = async (target: Endpoint, profile: string, capabilities: Schema.JsonObject = {}) => {
  const duplex = await Effect.runPromise(connect(target));
  if (duplex === "absent") throw new Error("The daemon does not listen.");
  const fence = newFenceToken();
  await duplex.write(preface("mcp", profile, installationServedAt(target), fence));
  const control = await Effect.runPromise(connect(target));
  if (control === "absent") throw new Error("The daemon does not listen.");
  await control.write(fencePreface(fence));
  void Array.fromAsync(control.readable).catch(() => undefined);
  let received = 0;
  const waiting = new Map<number, (reply: McpReply) => void>();
  const notices: Array<{ readonly method: string; readonly params?: unknown }> = [];
  const reader = duplex.readable.getReader();
  const decoder = new TextDecoder();
  const ended = (async () => {
    let held = "";
    for (let read = await reader.read(); !read.done; read = await reader.read()) {
      held += decoder.decode(read.value, { stream: true });
      received += read.value.length;
      void control.write(controlFrame(controlTags.handed, received)).catch(() => undefined);
      for (let end = held.indexOf("\n"); end !== -1; end = held.indexOf("\n")) {
        const message: McpReply | (typeof notices)[number] = JSON.parse(held.slice(0, end));
        held = held.slice(end + 1);
        if (!("method" in message)) waiting.get(message.id)?.(message);
        else notices.push(message);
      }
    }
  })()
    .catch(() => undefined)
    .then(control.destroy);
  let next = 0;
  const notify = (method: string, params: { readonly [key: string]: unknown }) => void duplex.write(new TextEncoder().encode(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`));
  const request = (method: string, { _meta = {}, ...params }: { readonly [key: string]: unknown; readonly _meta?: object } = {}) =>
    new Promise<McpReply>((resolve) => {
      next += 1;
      waiting.set(next, resolve);
      void duplex.write(new TextEncoder().encode(`${JSON.stringify({ jsonrpc: "2.0", id: next, method, params: { ...params, _meta: { ...mcpMeta, "io.modelcontextprotocol/clientCapabilities": capabilities, ..._meta } } })}\n`));
    });
  const tools = async () => {
    const { result } = await request("tools/list");
    const held = result?.["tools"];
    return (Array.isArray(held) ? held : []).filter(isObject);
  };
  const listed = async () => (await tools()).flatMap((tool) => (typeof tool["name"] === "string" ? [tool["name"]] : [])).sort();
  const accountSchemaOf = async (name: string) => {
    const input = (await tools()).find((tool) => tool["name"] === name)?.["inputSchema"];
    const properties = isObject(input) ? input["properties"] : undefined;
    return isObject(properties) ? properties["account"] : undefined;
  };
  const called = (name: string, args: { readonly [key: string]: Schema.Json }) => request("tools/call", { name, arguments: args });
  const listen = () => void request("subscriptions/listen", { notifications: { toolsListChanged: true } });
  const told = (kind: string) => notices.filter(({ method }) => method === kind);
  const changes = () => told("notifications/tools/list_changed").length;
  return { request, notify, tools, listed, accountSchemaOf, called, listen, changes, told, notices: (): ReadonlyArray<string> => notices.map(({ method }) => method), ended, close: () => {
    duplex.destroy();
    control.destroy();
  } };
};

export const testEngineOf = (program: string): readonly string[] => [...withOwnEndpoint, program];

export const testEngine = testEngineOf(path.join(import.meta.dir, "..", "src", "main.ts"));

export type ChildEnvironment = { readonly [key: string]: string };

export const childEnvironment = (home: string): ChildEnvironment => ({
  ...Object.fromEntries(Object.entries(process.env).flatMap(([key, value]) => (value === undefined || key === "XDG_DATA_HOME" ? [] : [[key, value]]))),
  HOME: home,
});

const ownDirectory = (home: string) => (process.platform === "darwin" ? path.join(home, "Library", "Application Support") : ownRuntime(home));

export const childTarget = (home: string): Endpoint => (process.platform === "win32" ? pipeOf(ownPipe(home), currentUserSid()) : socketIn(path.join(ownDirectory(home), "dev.ownmcp.desktop")));

export type CliOutcome = { readonly exitCode: number; readonly output: Schema.Json | undefined };

export const cliChild = async (env: ChildEnvironment, args: ReadonlyArray<string>, stdin?: string): Promise<CliOutcome> => {
  const child = Bun.spawn([process.execPath, ...testEngine, "cli", ...args, "--json"], { env, stdin: stdin === undefined ? "ignore" : new TextEncoder().encode(stdin), stdout: "pipe", stderr: "pipe" });
  const [stdout, exitCode] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  return { exitCode, output: stdout.trim() === "" ? undefined : JSON.parse(stdout) };
};

export const stdioChild = async (env: ChildEnvironment, data: string, profile: string) => {
  const transport = new StdioClientTransport({ command: process.execPath, args: [...testEngine, ...stdioAt(data, profile)], env: { ...env }, stderr: "pipe" });
  const client = new Client({ name: `ownmcp-${profile}`, version: "1.0.0" }, { versionNegotiation: { mode: { pin: "2026-07-28" } } });
  await client.connect(transport);
  return client;
};

export const actionOver = (target: Endpoint, name: string, input: unknown) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const duplex = yield* connect(target);
        if (duplex === "absent") return yield* Effect.die(new Error("The daemon does not listen."));
        const call = yield* callerOver(duplex, actions);
        return yield* Effect.result(call(name, input));
      }),
    ),
  );

const movable = () => {
  const real = Clock.Clock.defaultValue();
  let offset = 0;
  const millis = () => real.currentTimeMillisUnsafe() + offset;
  const nanos = () => real.currentTimeNanosUnsafe() + BigInt(offset) * 1_000_000n;
  const clock: Clock.Clock = {
    currentTimeMillisUnsafe: millis,
    currentTimeMillis: Effect.sync(millis),
    currentTimeNanosUnsafe: nanos,
    currentTimeNanos: Effect.sync(nanos),
    monotonicTimeNanosUnsafe: () => real.monotonicTimeNanosUnsafe(),
    monotonicTimeNanos: Effect.sync(() => real.monotonicTimeNanosUnsafe()),
    sleep: (duration) => real.sleep(duration),
  };
  return { clock, move: (by: number) => void (offset += by) };
};

export const shifted = () => {
  const { clock, move } = movable();
  return { clock, at: (iso: string) => move(Date.parse(iso) - clock.currentTimeMillisUnsafe()) };
};

const longestTimer = 2 ** 31 - 1;

export const pageQuestion = ceilings.timeMs + 5_000;

export const pollOfStop = 50;

const pingEvery = 5_000;

const realTimeOf = (limit: number) => Math.min(500, limit / 30);

export const passing = () => {
  const { clock, move } = movable();
  const sleepers = new Set<{ readonly limit: number; readonly until: number; readonly since: number; readonly arm: () => void }>();
  const started = new Map<number, number>();
  const sleep = (duration: Duration.Duration) => {
    const limit = Duration.toMillis(duration);
    if (!(limit > 0 && limit <= longestTimer)) return clock.sleep(duration);
    return Effect.callback<void>((resume) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const until = clock.currentTimeMillisUnsafe() + limit;
      const end = () => {
        sleepers.delete(sleeper);
        resume(Effect.void);
      };
      const sleeper = {
        limit,
        until,
        since: performance.now(),
        arm: () => {
          clearTimeout(timer);
          timer = setTimeout(end, Math.max(0, until - clock.currentTimeMillisUnsafe()));
        },
      };
      sleepers.add(sleeper);
      started.set(limit, (started.get(limit) ?? 0) + 1);
      sleeper.arm();
      return Effect.sync(() => {
        clearTimeout(timer);
        sleepers.delete(sleeper);
      });
    });
  };
  const pending = (limit: number) => [...sleepers].filter((sleeper) => sleeper.limit === limit);
  const waits = async (limit: number, least = 1, age = 0) => {
    const deadline = Date.now() + 15_000;
    while (pending(limit).filter(({ since }) => performance.now() - since >= age).length < least) {
      if (Date.now() > deadline) throw new Error(`No timer of ${limit} ms was pending for ${Math.round(age)} ms within 15 s.`);
      await Bun.sleep(10);
    }
  };
  const skip = (millis: number) => {
    const until = clock.currentTimeMillisUnsafe() + millis;
    if (pending(pageQuestion).some((question) => question.until <= until)) throw new Error("The clock of a page does not skip: this skip would end a question to a page before the page can end its own request.");
    move(millis);
    for (const sleeper of [...sleepers].toSorted((left, right) => left.until - right.until)) sleeper.arm();
  };
  const fired = async (limit: number, by: number) => {
    const passed = pending(limit).filter(({ until }) => until <= clock.currentTimeMillisUnsafe() + by);
    skip(by);
    while (passed.some((sleeper) => sleepers.has(sleeper))) await Bun.sleep(1);
  };
  const pass = async (limit: number, most = 1, by = limit) => {
    await waits(limit, 1, realTimeOf(limit));
    const { length } = pending(limit);
    if (length > most) throw new Error(`${length} timers of ${limit} ms are pending, and the test expects at most ${most}.`);
    await fired(limit, by);
  };
  const passBesidePing = async (limit: typeof pingEvery) => {
    await waits(limit, 2, realTimeOf(limit));
    await fired(limit, limit);
  };
  const passStopOfHanging = async (chromes = 1) => {
    for (const step of [stopSteps.close, stopSteps.terminate]) {
      await waits(pollOfStop, chromes);
      await fired(pollOfStop, Duration.toMillis(step));
    }
  };
  const passSeconds = async (seconds: number) => {
    for (let second = 0; second < seconds; second += 1) {
      skip(1_000);
      await Bun.sleep(100);
    }
  };
  return { clock: { ...clock, sleep }, pass, passBesidePing, passSeconds, passStopOfHanging, skip, waits, idle: (limit: number) => pending(limit).length === 0, now: () => clock.currentTimeMillisUnsafe(), started: (limit: number) => started.get(limit) ?? 0 };
};

export const entryProfiles = ["default", "local", "local-user"] as const;

export const entryEngine = async (made: () => string, accounts: ReadonlyArray<Enrolled>, site: ReturnType<typeof fixtureSite>, clock?: Clock.Clock) => {
  const root = made();
  const home = made();
  await seedAccounts(root);
  writeFileSync(path.join(root, "profiles.json"), JSON.stringify({ profiles: entryProfiles.map((id) => ({ id, desktopControl: false })) }));
  const env = childEnvironment(home);
  const target = childTarget(home);
  const source = sourceWith(accounts);
  const { lease, acquired } = scriptedLease(() => Effect.succeed(site.executor));
  const daemon = runDaemon(platformAt(root).place, target, undefined, enrolmentOf(source, lease), clock);
  await daemon.announced;
  const clients: Array<Client> = [];
  const stdio = async (profile: string) => {
    const client = await stdioChild(env, root, profile);
    clients.push(client);
    return client;
  };
  const stop = async () => {
    for (const client of clients.splice(0)) await client.close().catch(() => undefined);
    await daemon.stop();
  };
  const claims = () => withJournal(root, "retained", (journal) => journal.claims);
  return { root, env, target, source, acquired, stdio, stop, claims, cli: (args: ReadonlyArray<string>, stdin?: string) => cliChild(env, args, stdin) };
};

if (import.meta.main) {
  keepMemoryOutOfDumps();
  const [root, target, ...accounts] = process.argv.slice(2);
  if (root === undefined || target === undefined) process.exit(2);
  const endpoint: Endpoint = JSON.parse(target);
  const engine = runDaemon(platformAt(root).place, endpoint, undefined, accounts.length === 0 ? undefined : chromeEnrolment(root, sourceWith(accounts.map((account) => enrolled(account)))).enrolment);
  const ended = await Promise.race([engine.announced.then(() => undefined), engine.exit]);
  console.log(JSON.stringify(engine.logs));
  if (ended !== undefined) process.exit(1);
  await engine.exit;
}
