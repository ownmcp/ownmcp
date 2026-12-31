import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Client } from "@modelcontextprotocol/client";
import type { Grant, Level } from "@ownmcp.dev/contracts/grant";
import { type CompiledRecipe, validateRecipe } from "@ownmcp.dev/format/document";
import { Cause, type Clock, Effect, Exit, Layer, Logger, ManagedRuntime, Result, Schema, SubscriptionRef } from "effect";
import { recipeSource } from "../../../../fixtures/site/ports.ts";
import { type CsrfOptions, FixtureSite, fixedPorts, layerWith } from "../../../../fixtures/site/site.ts";
import type { Operation } from "../../../../fixtures/site/state.ts";
import { callAction, childEnvironment, childTarget, chromeEnrolment, cliChild, type CommitFailure, enrolled, entryProfiles, errorClassOf, evaluatedIn, type FixtureOptions, fixtureRecipes, grantOver, integration, mcpAt, type McpReply, platformAt, runDaemon, seedAccounts, servesFrom, shifted, sourceWith, stdioChild, testEndpoint, watching, withJournal } from "../platform-engine.ts";

type Site = FixtureSite["Service"];

const levelled = (profile: string, defaultLevel: Level): Grant => ({ principal: { entry: "stdio", profile }, selection: { kind: "allAccounts", defaultLevel }, newTools: "level", known: [], entries: [] });

const everyAccount = levelled("default", "readWrite");

const temporary = (prefix: string) => mkdtempSync(path.join(process.platform === "win32" ? tmpdir() : "/tmp", prefix));

const isObject = (value: unknown): value is Schema.JsonObject => typeof value === "object" && value !== null && !Array.isArray(value);

const Observation = Schema.Struct({ source: Schema.String, readAt: Schema.Number, attribution: Schema.Json, rows: Schema.optionalKey(Schema.Json) });

const isObservation = Schema.is(Observation);

const Located = Schema.Struct({ targetInfos: Schema.Array(Schema.Struct({ targetId: Schema.String, url: Schema.String })) });

export type Answer = { readonly result: Schema.Json | undefined; readonly error: Schema.Json | undefined; readonly observation: typeof Observation.Type | undefined; readonly meta: Schema.Json | undefined; readonly attempt: string | undefined; readonly text: string; readonly code: number | undefined };

const answerOf = (reply: McpReply): Answer => {
  const meta = reply.result?.["_meta"];
  const observation = isObject(meta) ? meta["ownmcp/observation"] : undefined;
  const attempt = isObject(meta) ? field(meta["ownmcp/attempt"], "attemptId") : undefined;
  return { result: reply.result?.["structuredContent"], error: errorClassOf(reply), observation: isObservation(observation) ? observation : undefined, meta: isObject(meta) ? meta["ownmcp/error"] : undefined, attempt: typeof attempt === "string" ? attempt : undefined, text: JSON.stringify(reply.result?.["content"] ?? null), code: reply.error?.code };
};

export const field = (value: unknown, name: string) => (isObject(value) ? value[name] : undefined);

export const listIn = (value: Schema.Json | undefined, name: string): ReadonlyArray<Schema.Json> => {
  const held = field(value, name);
  return Array.isArray(held) ? held : [];
};

export const idsOf = ({ result }: Answer) => listIn(result, "items").map((item) => field(item, "id"));

export const continuationOf = ({ result }: Answer) => {
  const continuation = field(result, "continuation");
  return typeof continuation === "string" ? continuation : undefined;
};

const operations = ["conversations", "conversation", "search", "messages", "compose", "receipt", "limited", "redirect", "send", "transport"] as const satisfies ReadonlyArray<Operation>;

type Sent = { readonly [operation in (typeof operations)[number]]?: number };

const requestsOf = (site: Site, operation: Operation) => Effect.map(site.count(operation), ({ requests }) => requests);

const countsAt = (site: Site) => Effect.runPromise(Effect.all({ api: Effect.forEach(operations, (operation) => requestsOf(site, operation)), session: requestsOf(site, "session") }));

type Rule = { readonly matches: (method: string, url: URL, headers: Headers) => boolean; readonly answer: (forward: () => Promise<Response>, url: URL) => Response | Promise<Response> };

export const rewritten = (change: (body: Schema.JsonObject) => Schema.JsonObject) => async (forward: () => Promise<Response>) => {
  const reply = await forward();
  const body: unknown = await reply.json();
  if (!isObject(body)) throw new Error("The site answered no JSON object.");
  return Response.json(change(body), { status: reply.status });
};

export const frontOver = (origin: string) => {
  let rules: ReadonlyArray<Rule> = [];
  const seen: Array<string> = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: fixedPorts.origin,
    idleTimeout: 0,
    fetch: async (request) => {
      const url = new URL(request.url);
      const body = request.method === "GET" ? undefined : await request.arrayBuffer();
      const headers = new Headers(request.headers);
      headers.delete("host");
      const forward = () => fetch(`${origin}${url.pathname}${url.search}`, { method: request.method, headers, redirect: "manual", ...(body === undefined ? {} : { body }) });
      if (url.pathname.startsWith("/api/")) seen.push(`${request.method} ${url.pathname}${url.search}`);
      return rules.find((rule) => rule.matches(request.method, url, request.headers))?.answer(forward, url) ?? forward();
    },
  });
  return {
    during: async <A>(rule: Rule, work: () => Promise<A>) => {
      rules = [rule, ...rules];
      try {
        return await work();
      } finally {
        rules = rules.filter((held) => held !== rule);
      }
    },
    requests: (): ReadonlyArray<string> => [...seen],
    stop: () => server.stop(true),
  };
};

export type Front = ReturnType<typeof frontOver>;

export const arrival = (reached: Promise<void>) => (call: Promise<unknown>) =>
  Promise.race([
    reached,
    call.then(() => {
      throw new Error("The call ended before it reached the hold.");
    }),
  ]);

export const heldOnce = (matches: Rule["matches"], passing = 0) => {
  const reached = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  let passed = 0;
  const rule: Rule = {
    matches: (method, url, headers) => passed <= passing && matches(method, url, headers),
    answer: async (forward) => {
      passed += 1;
      if (passed <= passing) return forward();
      const reply = await forward();
      const body = await reply.arrayBuffer();
      reached.resolve();
      await released.promise;
      return new Response(body, { status: reply.status, headers: reply.headers });
    },
  };
  return { rule, reachedBy: arrival(reached.promise), release: () => released.resolve() };
};

type Intercept = NonNullable<Parameters<typeof watching>[0]>;

export const withheldOnce = (matches: Rule["matches"]) => {
  const reached = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  let taken = false;
  const rule: Rule = {
    matches: (method, url, headers) => !taken && matches(method, url, headers),
    answer: async () => {
      taken = true;
      reached.resolve();
      await released.promise;
      return new Response(null, { status: 503 });
    },
  };
  return { rule, reachedBy: arrival(reached.promise), release: () => released.resolve() };
};

export const erasureKilledAfterIntent = async (root: string, account: string) => {
  const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "..", "mirror-start-child.ts"), root, "erase", account, "intent"], { stdin: "ignore", stdout: "pipe", stderr: "inherit" });
  const [stdout] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  if (!stdout.includes("killed-after-intent")) throw new Error("The erasure ended before it was killed.");
};

export const failingMarker = () => {
  let armed: CommitFailure | undefined;
  let marking = false;
  const stores: FixtureOptions = {
    executed: (_, statement) => {
      if (armed !== undefined && statement.includes("SET state = 'dispatched', dispatched_at")) marking = true;
    },
    commit: () => {
      if (!marking) return undefined;
      const failure = armed;
      [armed, marking] = [undefined, false];
      return failure;
    },
  };
  return { stores, arm: (failure: CommitFailure) => void (armed = failure), fired: () => armed === undefined };
};

const expressionIn = (params: object | undefined) => {
  const expression: unknown = params === undefined ? undefined : Reflect.get(params, "expression");
  return typeof expression === "string" ? expression : "";
};

export const beforeLastCheck = (arrive: () => Promise<void>, timeLimit: number): Intercept => {
  let [prepared, arrived] = [false, false];
  return (_, chrome) => (method, params, sessionId, within) =>
    Effect.suspend(() => {
      const expression = method === "Runtime.evaluate" ? expressionIn(params) : "";
      prepared ||= expression.includes('"send":false');
      if (arrived || !prepared || !expression.includes('"send":true')) return chrome.call(method, params, sessionId, within);
      arrived = true;
      return Effect.andThen(Effect.promise(arrive), chrome.call(method, { ...params, expression: expression.replace(/"timeLimit":\d+/u, `"timeLimit":${timeLimit}`) }, sessionId, within));
    });
};

export const pausedCalls = () => {
  type Stop = { readonly side: "before" | "after"; readonly matches: (expression: string) => boolean; readonly reached: PromiseWithResolvers<void>; readonly released: PromiseWithResolvers<void> };
  let next: Stop | undefined;
  const intercept: Intercept = (_, chrome) => (method, params, sessionId, within) =>
    Effect.suspend(() => {
      const call = chrome.call(method, params, sessionId, within);
      const stop = next;
      if (stop === undefined || method !== "Runtime.evaluate" || !stop.matches(expressionIn(params))) return call;
      next = undefined;
      const held = Effect.promise(() => {
        stop.reached.resolve();
        return stop.released.promise;
      });
      return stop.side === "before" ? Effect.andThen(held, call) : Effect.tap(call, () => held);
    });
  const pause = (side: Stop["side"], matches: Stop["matches"]) => {
    const stop: Stop = { side, matches, reached: Promise.withResolvers<void>(), released: Promise.withResolvers<void>() };
    next = stop;
    return { reachedBy: arrival(stop.reached.promise), release: () => stop.released.resolve() };
  };
  return { intercept, before: (matches: Stop["matches"]) => pause("before", matches), after: (matches: Stop["matches"]) => pause("after", matches) };
};

export const midweek = () => {
  const time = shifted();
  time.at("2100-03-10T10:00:00.000Z");
  return time.clock;
};

const engineEntry = path.join(import.meta.dir, "child", "engine.ts");

const engineProcessAt = async (root: string, accounts: ReadonlyArray<string>, clock: Clock.Clock | undefined) => {
  const directory = temporary("ownmcp-fixture-endpoint-");
  const target = testEndpoint(directory);
  servesFrom(target, root);
  const ahead = clock === undefined ? 0 : clock.currentTimeMillisUnsafe() - Date.now();
  const child = Bun.spawn([process.execPath, engineEntry, root, JSON.stringify(target), String(ahead), ...accounts], { stdin: "ignore", stdout: "pipe", stderr: "inherit" });
  const stop = async () => {
    child.kill("SIGKILL");
    await child.exited;
    rmSync(directory, { recursive: true, force: true });
  };
  try {
    const first = await child.stdout.getReader().read();
    if (first.done) throw new Error("The engine process ended before it listened.");
    await grantOver(target, everyAccount, accounts);
    const client = await mcpAt(target, "default");
    return {
      target,
      client,
      watch: watching(),
      source: undefined,
      stop: () => {
        client.close();
        return stop();
      },
    };
  } catch (error) {
    await stop();
    throw error;
  }
};

const recipeText = recipeSource("recipe");

const recipeWith = (part: "auth" | "operations" | "tools", change: (held: Schema.JsonObject) => Schema.JsonObject): CompiledRecipe => {
  const document: unknown = JSON.parse(recipeText);
  const held = field(document, part);
  if (!isObject(document) || !isObject(held)) throw new Error(`The recipe holds no ${part}.`);
  return Result.getOrThrow(validateRecipe(new TextEncoder().encode(JSON.stringify({ ...document, [part]: change(held) }))));
};

export const changedRecipe = (change: (tools: Schema.JsonObject) => Schema.JsonObject) => recipeWith("tools", change);

export const recipeWithQuery = (id: string, query: ReadonlyArray<Schema.Json>) =>
  recipeWith("operations", (operations) => {
    const operation = operations[id];
    const request = field(operation, "request");
    if (!isObject(operation) || !isObject(request)) throw new Error(`The recipe holds no operation ${id}.`);
    return { ...operations, [id]: { ...operation, request: { ...request, query } } };
  });

export const recipeWithAuth = (added: Schema.JsonObject) => recipeWith("auth", (auth) => ({ ...auth, ...added }));

type Started = { readonly accounts: ReadonlyArray<string>; readonly clock: Clock.Clock | undefined; readonly intercept: Intercept | undefined; readonly stores: FixtureOptions | undefined; readonly home: string | undefined; readonly recipe?: CompiledRecipe | undefined };

const engineAt = async (root: string, { accounts, clock, intercept, stores, home, recipe }: Started) => {
  const directory = temporary("ownmcp-fixture-endpoint-");
  const watch = watching(intercept);
  const source = sourceWith(accounts.map((account) => enrolled(account)));
  const chrome = chromeEnrolment(root, source, watch.instrument, recipe === undefined ? fixtureRecipes : new Map([...fixtureRecipes, [integration, recipe]]));
  const target = home === undefined ? testEndpoint(directory) : childTarget(home);
  const daemon = runDaemon(platformAt(root, stores).place, target, undefined, chrome.enrolment, clock);
  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    await daemon.stop();
    rmSync(directory, { recursive: true, force: true });
  };
  try {
    await Promise.race([daemon.announced, daemon.exit.then((exit) => Promise.reject(new Error(`The daemon ended before it listened: ${Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "no failure"}`)))]);
    await grantOver(target, everyAccount, accounts);
    const client = await mcpAt(target, "default");
    return {
      target,
      client,
      watch,
      source,
      stop: () => {
        client.close();
        return stop();
      },
    };
  } catch (error) {
    await stop();
    throw error;
  }
};

const LimitRows = Schema.Struct({ limits: Schema.Array(Schema.Struct({ key: Schema.String, name: Schema.NullOr(Schema.String), spent: Schema.Number, configured: Schema.Struct({ revision: Schema.String }) })) });

export interface Options {
  readonly accounts?: ReadonlyArray<string>;
  readonly csrf?: CsrfOptions;
  readonly clock?: Clock.Clock;
  readonly intercept?: Intercept;
  readonly killable?: boolean;
  readonly entries?: boolean;
  readonly desktopControl?: boolean;
  readonly stores?: FixtureOptions;
  readonly recipe?: CompiledRecipe;
}

const engineOn = async (site: Site, root: string, { accounts = ["a"], clock, intercept, stores, killable = false, entries = false, desktopControl = false, recipe }: Options) => {
  await seedAccounts(root, accounts);
  writeFileSync(path.join(root, "profiles.json"), JSON.stringify({ profiles: [...entryProfiles, "second"].map((id) => ({ id, desktopControl })) }));
  const home = entries ? path.join(root, "home") : undefined;
  if (home !== undefined) mkdirSync(home);
  const clients: Array<Client> = [];
  const disconnect = async () => {
    for (const client of clients.splice(0)) await client.close().catch(() => undefined);
  };
  const environment = () => {
    if (home === undefined) throw new Error("The engine has no entries for a child process.");
    return childEnvironment(home);
  };
  let running = killable ? await engineProcessAt(root, accounts, clock) : await engineAt(root, { accounts, clock, intercept, stores, home, recipe });
  const limited = async (key: "class" | "route" | "day", name: string | null, limit: number) => {
    const account = "a";
    const { limits } = Schema.decodeUnknownSync(LimitRows)(await callAction(running.target, "limit show", { account }));
    const row = limits.find((held) => held.key === key && held.name === name);
    if (row === undefined) throw new Error(`limit show lists no ${key} ${name ?? ""} for ${account}.`);
    await callAction(running.target, "limit set", { account, key, ...(name === null ? {} : { name }), limit, expectedRevision: row.configured.revision });
  };
  return {
    engine: {
      site,
      root,
      stopSite: () => Effect.runPromise(site.stop),
      startSite: () => Effect.runPromise(site.start),
      call: async (tool: string, input: { readonly [key: string]: Schema.Json }, account: string | null = "a") => answerOf(await running.client.called(tool, account === null ? input : { account, ...input })),
      listed: () => running.client.listed(),
      granted: (profile: string, level: Level, held: ReadonlyArray<{ readonly account: string; readonly level: Level; readonly exceptions: ReadonlyArray<string> }> = []) =>
        grantOver(running.target, { ...levelled(profile, level), entries: held.map((entry) => ({ kind: "account", integration, ...entry })) }, accounts),
      paused: async (account: string, state = true) => {
        if (running.source === undefined) throw new Error("The accounts of an engine process are fixed.");
        await Effect.runPromise(SubscriptionRef.update(running.source, (held) => held.map((entry) => (entry.account === account ? enrolled(account, state) : entry))));
      },
      signedInAgain: async (account: string) => {
        if (running.source === undefined) throw new Error("The accounts of an engine process are fixed.");
        await Effect.runPromise(SubscriptionRef.update(running.source, (held) => held.map((entry) => (entry.account === account ? { ...entry, connection: entry.connection + 1 } : entry))));
      },
      declaring: async <A>(capabilities: Schema.JsonObject, use: (client: Awaited<ReturnType<typeof mcpAt>>) => Promise<A>) => {
        const client = await mcpAt(running.target, "default", capabilities);
        try {
          return await use(client);
        } finally {
          client.close();
        }
      },
      stdio: async (profile: string) => {
        const client = await stdioChild(environment(), root, profile);
        clients.push(client);
        return client;
      },
      cli: (args: ReadonlyArray<string>, input?: Schema.Json) => cliChild(environment(), args, input === undefined ? undefined : JSON.stringify(input)),
      connected: async <A>(profile: "default" | "second", use: (call: (tool: string, input: { readonly [key: string]: Schema.Json }) => Promise<Answer>) => Promise<A>) => {
        if (profile === "second") await grantOver(running.target, { ...everyAccount, principal: { entry: "stdio", profile } }, accounts);
        const client = await mcpAt(running.target, profile);
        try {
          return await use(async (tool, input) => answerOf(await client.called(tool, { account: "a", ...input })));
        } finally {
          client.close();
        }
      },
      sent: async <A>(work: () => Promise<A>) => {
        const before = await countsAt(site);
        const value = await work();
        const after = await countsAt(site);
        const requests: Sent = Object.fromEntries(operations.flatMap((operation, index) => (after.api[index] === before.api[index] ? [] : [[operation, (after.api[index] ?? 0) - (before.api[index] ?? 0)]])));
        return { value, requests, proved: after.session > before.session };
      },
      chromeStarts: () => running.watch.watched().length,
      inTabs: async (expression: string, account?: string) => {
        const generation = running.watch.watched().findLast((started) => account === undefined || started.account === account);
        if (generation === undefined) throw new Error("The lease started no Chrome.");
        return evaluatedIn(generation, expression, Schema.Json);
      },
      onLocalhost: async (place: "frame" | "page", expression: string, account: string) => {
        const generation = running.watch.watched().findLast((started) => started.account === account);
        if (generation === undefined) throw new Error("The lease started no Chrome.");
        const url = `${site.secondOrigin.replace("127.0.0.1", "localhost")}/${place}/${crypto.randomUUID()}`;
        if (place === "frame") await evaluatedIn({ ...generation, made: generation.made.slice(0, 1) }, `document.body.append(Object.assign(document.createElement("iframe"), { src: "${url}" })); true`, Schema.Json);
        else await Effect.runPromise(generation.chrome.call("Target.createTarget", { url }));
        for (;;) {
          const { targetInfos } = Schema.decodeUnknownSync(Located)(await Effect.runPromise(generation.chrome.call("Target.getTargets", { filter: [{ type: "tab", exclude: true }, {}] })));
          const made = targetInfos.flatMap((target) => (target.url === url ? [target.targetId] : []));
          const [value = false] = await evaluatedIn({ ...generation, made }, `location.href === "${url}" && document.readyState === "complete" ? ${expression} : false`, Schema.Json).catch(() => []);
          if (value !== false) return value;
          await Bun.sleep(50);
        }
      },
      replaceDocuments: async (change: string) => {
        const generation = running.watch.watched().at(-1);
        if (generation === undefined) throw new Error("The lease started no Chrome.");
        await evaluatedIn(generation, `globalThis.replaced = false; setTimeout(() => { ${change} }, 0); true`, Schema.Json);
        const ready = () => evaluatedIn(generation, `globalThis.replaced === undefined && document.readyState === "complete"`, Schema.Json).catch(() => [false]);
        while (!(await ready()).every((value) => value === true)) await Bun.sleep(50);
      },
      killChrome: (account?: string) => {
        const generation = running.watch.watched().findLast((started) => account === undefined || started.account === account);
        if (generation === undefined) throw new Error("The lease started no Chrome.");
        process.kill(generation.pid, "SIGKILL");
      },
      outcomes: () => withJournal(root, "retained", (journal) => Effect.map(journal.claims, (claims) => claims.flatMap(({ operation, outcome }) => (operation === "sendMessage" || operation === "transportWrite" ? [outcome] : [])))),
      spent: async (account = "a") => {
        const { limits } = Schema.decodeUnknownSync(LimitRows)(await callAction(running.target, "limit show", { account }));
        return Object.fromEntries(limits.map(({ key, name, spent }) => [name === null ? key : `${key} ${name}`, spent]));
      },
      limited,
      limitReads: (limit: number) => limited("class", "read", limit),
      restart: async (order = accounts, { recipe: next = recipe, stopped }: { readonly recipe?: CompiledRecipe; readonly stopped?: () => Promise<unknown> } = {}) => {
        await disconnect();
        await running.stop();
        await stopped?.();
        running = await engineAt(root, { accounts: order, clock, intercept, stores, home, recipe: next });
      },
    },
    stop: async () => {
      await disconnect();
      await running.stop();
    },
  };
};

export type Engine = Awaited<ReturnType<typeof engineOn>>["engine"];

const composedOver = async <A>(options: Options, fronted: boolean, use: (engine: Engine, front: Front | undefined) => Promise<A>) => {
  const ports = fronted ? { ...fixedPorts, origin: 0 } : fixedPorts;
  const runtime = ManagedRuntime.make(Layer.merge(layerWith({ ports, ...(options.csrf === undefined ? {} : { csrf: options.csrf }) }), Logger.layer([])));
  const root = temporary("ownmcp-fixture-");
  try {
    const site = await runtime.runPromise(FixtureSite);
    const front = fronted ? frontOver(site.origin) : undefined;
    try {
      const { engine, stop } = await engineOn(site, root, options);
      try {
        return await use(engine, front);
      } finally {
        await stop();
      }
    } finally {
      await front?.stop();
    }
  } finally {
    await runtime.dispose();
    rmSync(root, { recursive: true, force: true });
  }
};

export const composed = <A>(options: Options, use: (engine: Engine) => Promise<A>) => composedOver(options, false, use);

export const composedBehindFront = <A>(options: Options, use: (engine: Engine, front: Front) => Promise<A>) =>
  composedOver(options, true, (engine, front) => {
    if (front === undefined) throw new Error("The front did not start.");
    return use(engine, front);
  });

export const behindFront = async <A>(use: (front: Front, site: Site) => Promise<A>) => {
  const runtime = ManagedRuntime.make(Layer.merge(layerWith({ ports: { ...fixedPorts, origin: 0 } }), Logger.layer([])));
  try {
    const site = await runtime.runPromise(FixtureSite);
    const front = frontOver(site.origin);
    try {
      return await use(front, site);
    } finally {
      await front.stop();
    }
  } finally {
    await runtime.dispose();
  }
};
