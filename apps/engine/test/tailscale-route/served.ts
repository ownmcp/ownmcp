import type { ActionName, Input } from "@ownmcp.dev/actions/registry";
import type { Grant, Level, Principal, Registration } from "@ownmcp.dev/contracts/grant";
import type { Executor } from "@ownmcp.dev/core/executor";
import type { Registry } from "@ownmcp.dev/front/server";
import { Context, Effect, Exit, Schema, Scope, SubscriptionRef } from "effect";
import { expect } from "bun:test";
import type { OpenRoute, RouteDriver } from "../../src/daemon.ts";
import { AuthorityGate } from "../../src/gate.ts";
import { productToolbox } from "../../src/product.ts";
import { freshGrant, tailscale } from "../../src/profiles.ts";
import { bindingOf, type Owner } from "../../src/tailscale-route/issuer/binding.ts";
import { type Issuer, IssuerStore } from "../../src/tailscale-route/issuer/issuer.ts";
import type { ShellControl } from "../../src/supervised.ts";
import type { Listener } from "../../src/tailscale-route/listener.ts";
import { scratch } from "../harness.ts";
import { callAction, enrolled, enrolmentOf, errorClassOf, type FixtureOptions, fixtureSite, type McpReply, mcpAt, platformAt, runDaemon, scriptedLease, seedAccounts, sourceWith, testEndpoint, withJournal } from "../platform-engine.ts";
import { gate } from "../registered-accounts.ts";
import { host, issuer, listen, onEnd, post, prefix, raw, rpc, silenced, until, watchedTools, wideUri } from "./harness.ts";
import { type Moving, moving } from "./issuer.ts";
import { owner, signInOver } from "./sign-in.ts";
import { openStandIn } from "../../src/probe-stand-in.ts";

export const place = { host, prefix };

const drivenRoute = () => {
  const ready = Promise.withResolvers<{ readonly issuer: Issuer; readonly authority: AuthorityGate; readonly open: (owner: Owner) => Promise<{ readonly listener: Listener; readonly close: () => Promise<void> }> }>();
  const driver: RouteDriver = (openRoute: OpenRoute) =>
    Effect.gen(function* () {
      const context = yield* Effect.context<IssuerStore | Scope.Scope>();
      const open = (bound: Owner) =>
        Effect.runPromise(
          Effect.gen(function* () {
            const scope = yield* Scope.fork(Context.get(context, Scope.Scope));
            const listener = yield* Scope.provide(openRoute({ place, owner: bound }), scope);
            return { listener, close: () => Effect.runPromise(Scope.close(scope, Exit.void)) };
          }).pipe(Effect.provideContext(context)),
        );
      ready.resolve({ issuer: Context.get(context, IssuerStore), authority: yield* AuthorityGate, open });
      return yield* Effect.never;
    });
  return { driver, ready: ready.promise };
};

const settledSite = (site: Executor) => {
  let running = 0;
  const counted = <A, E, R>(call: Effect.Effect<A, E, R>) =>
    Effect.suspend(() => {
      running += 1;
      return Effect.ensuring(call, Effect.sync(() => void (running -= 1)));
    });
  const executor: Executor = { ...site, read: (request) => counted(site.read(request)), write: (request) => counted(site.write(request)) };
  const settled = () =>
    until(() => running === 0, 20_000).catch(() => {
      throw new Error("The clock is set forward while a call to the site runs, and the call would end at its deadline.");
    });
  return { executor, settled };
};

export type ServedOptions = {
  readonly root?: string;
  readonly fixture?: FixtureOptions;
  readonly time?: { readonly clock: Moving["clock"]; readonly later: (ms: number) => void | Promise<void> };
  readonly accounts?: ReadonlyArray<string>;
  readonly executor?: (site: Executor) => Executor;
  readonly toolbox?: Parameters<typeof runDaemon>[8];
  readonly shell?: ShellControl;
};

export type Served = Awaited<ReturnType<typeof servedAt>>;

export const servedAt = async ({ root, fixture = {}, time = moving(), accounts = ["a"], executor = (site) => site, toolbox, shell }: ServedOptions = {}) => {
  const data = root ?? scratch("served");
  if (root === undefined) await seedAccounts(data);
  const site = fixtureSite();
  const calls = settledSite(executor(site.executor));
  const { lease } = scriptedLease(() => Effect.succeed(calls.executor));
  const later = async (ms: number) => {
    await calls.settled();
    await time.later(ms);
  };
  const target = testEndpoint(scratch("served-endpoint"));
  const source = sourceWith(accounts.map((account) => enrolled(account)));
  const { driver, ready } = drivenRoute();
  const daemon = runDaemon(platformAt(data, fixture).place, target, undefined, enrolmentOf(source, lease), time.clock, undefined, shell, driver, toolbox);
  let stopping: ReturnType<typeof daemon.stop> | undefined;
  const stop = () => (stopping ??= daemon.stop());
  onEnd(async () => void (await stop()));
  await daemon.announced;
  const { issuer: store, authority, open } = await ready;
  type Opened = { readonly listener: Listener; readonly port: number; readonly switchOff: () => Promise<void> };
  let current: Opened | undefined;
  const route = () => {
    if (current === undefined) throw new Error("The route is not open.");
    return current;
  };
  const switchOn = async (bound = owner) => {
    const { listener, close } = await open(bound);
    const standIn = await openStandIn({ port: listener.port, prefix, login: bound.login });
    onEnd(standIn.close);
    const opened: Opened = { listener, port: standIn.port, switchOff: close };
    current = opened;
    return opened;
  };
  const use = (opened: Opened) => void (current = opened);
  const pause = async (account: string) => {
    await Effect.runPromise(SubscriptionRef.set(source, accounts.map((each) => enrolled(each, each === account))));
    return await action("account pause", { account });
  };
  const action = <Name extends ActionName>(name: Name, input: Input<Name>) => callAction(target, name, input);
  const sentWith = (token: string) => ({ path: "/mcp", token });
  const rebind = (bound: Owner) => Effect.runPromise(store.bind(bindingOf(bound)));
  const called = (token: string, name: string, input: Readonly<Record<string, unknown>> = {}) => rpc(post(route(), "tools/call", { name, arguments: input }, sentWith(token)));
  const calling = (token: string, name: string, input: Readonly<Record<string, unknown>> = {}, held = 0) => raw(route(), "tools/call", { name, arguments: input }, sentWith(token), held);
  const listening = (token: string) => listen(route(), "A", sentWith(token));
  const toolsOf = async (token: string): Promise<ReadonlyArray<string>> => (await rpc(post(route(), "tools/list", {}, sentWith(token)))).body.result.tools.map(({ name }: { readonly name: string }) => name).sort();
  const registriesOf = (clientId: string) => route().listener.registrations().filter((held) => held.clientId === clientId).length;
  return { root: data, target, site, time: { clock: time.clock, later }, store, authority, logs: daemon.logs, stop, switchOn, use, rebind, route, action, pause, called, calling, listening, toolsOf, registriesOf, local: (profile = "default") => mcpAt(target, profile), ...signInOver(() => route().port) };
};

export const routeOpenedBeside = async () => {
  const beside = await servedAt();
  await beside.switchOn();
};

export const registrationOf = (clientId: string): Registration => ({ issuer, clientId });

export const replyIn = (text: string): McpReply => {
  const line = text.split("\n").findLast((each) => each.startsWith("data: ") || each.startsWith('{"jsonrpc"'));
  if (line === undefined) throw new Error("The stream holds no answer.");
  return JSON.parse(line.replace(/^data: /, ""));
};

export const outcomeOf = (reply: McpReply) => reply.error?.code ?? errorClassOf(reply) ?? reply.result?.["structuredContent"];

export const resultOf = ({ status, body }: { readonly status: number; readonly body?: McpReply }) => (body === undefined ? status : outcomeOf(body));

type Calling = Awaited<ReturnType<Served["calling"]>>;

export const answerTo = async (client: Calling) => {
  await client.until(({ text, closed }) => closed || (text.includes("\r\n\r\n") && text.includes('"id":1')));
  return client.state.text.includes('"id":1') ? outcomeOf(replyIn(client.state.text)) : await client.status();
};

export const heldSite = (operation = "getConversation") => {
  const [read, write] = [gate(), gate()];
  const started = { reads: 0, writes: 0 };
  const counted = (kind: keyof typeof started) => Effect.sync(() => void (started[kind] += 1));
  const executor = (site: Executor): Executor => ({
    ...site,
    read: (request) => (request.operation === operation ? Effect.tap(site.read(request), () => Effect.andThen(counted("reads"), read.wait)) : site.read(request)),
    write: (request) => Effect.tap(site.write(request), () => Effect.andThen(counted("writes"), write.wait)),
  });
  return { read, write, executor, reach: (reads: number, writes: number) => until(() => started.reads >= reads && started.writes >= writes, 20_000) };
};

export const silentClient = () => {
  let registry: Registry | undefined;
  const toolbox = Effect.map(productToolbox, (made) => ({ ...made, catalog: { ...made.catalog, tools: watchedTools(made.catalog, (found) => void (registry = found)) } }));
  const connect = async (engine: Served, access: string) => {
    const client = await raw(engine.route().listener, "subscriptions/listen", { notifications: { resourceSubscriptions: [wideUri] } }, { token: access, headers: { "tailscale-user-login": owner.login } });
    await client.until(({ text }) => text.includes("acknowledged"));
    client.socket.pause();
    if (registry === undefined) throw new Error("No registry was built.");
    await silenced(registry);
  };
  return { toolbox, connect };
};

export const conversation = { account: "a", id: "c-1" };

export const message = { account: "a", conversation: "c-1", text: "hi", intentId: "i-1" };

export const sent = { id: "c-1-m2" };

export const otherOwner = { ...owner, node: "secret-other-node" };

export const read = expect.objectContaining({ id: "c-1" });

export const levelled = (clientId: string, level: Level): Grant => ({ ...freshGrant(tailscale(registrationOf(clientId))), selection: { kind: "allAccounts", defaultLevel: level } });

export const claimsOf = (root: string) => withJournal(root, "retained", (journal) => Effect.map(journal.claims, (claims) => claims.map(({ operation, state, outcome }) => [operation, state, outcome])));

const Listed = Schema.Struct({ registrations: Schema.Array(Schema.Struct({ clientId: Schema.String, usedAt: Schema.optionalKey(Schema.Unknown), answeredAt: Schema.optionalKey(Schema.Unknown) })) });

export const registeredIn = (list: unknown) => Schema.decodeUnknownSync(Listed)(list).registrations;

export const running = async (engine: Served, access: string) => ({
  listening: await engine.listening(access),
  reading: await engine.calling(access, "get_conversation", conversation),
  writing: await engine.calling(access, "send_message", message),
});

export const heldGate = async ({ authority }: Pick<Served, "authority">, clientId: string) => {
  const held = gate();
  void Effect.runPromise(authority.changing(tailscale(registrationOf(clientId)))(held.wait));
  await held.reached;
  let arrived = 0;
  const { holding } = authority;
  Object.assign(authority, { holding: (principal: Principal) => <A, E, R>(work: Effect.Effect<A, E, R>) => Effect.andThen(Effect.sync(() => void (arrived += 1)), holding(principal)(work)) });
  return { waiting: (count: number) => until(() => arrived >= count, 20_000), release: () => held.open() };
};

export const breakable = () => {
  const state: { commit?: "before"; read?: true } = {};
  return {
    state,
    fixture: {
      commit: (file: string) => (file.endsWith("registrations.sqlite") ? state.commit : undefined),
      executed: (file: string, statement: string) => {
        if (state.read === true && file.endsWith("registrations.sqlite") && statement.includes("FROM registration LEFT JOIN")) throw new Error("The fixture carrier cannot read secret-rows.");
      },
    },
  };
};
