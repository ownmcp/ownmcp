import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Grant } from "@ownmcp/contracts/grant";
import { Cause, Effect, Exit, Layer, Logger, ManagedRuntime, Schema } from "effect";
import { FixtureSite, fixedPorts, layerWith } from "../../../../fixtures/site/site.ts";
import type { Operation } from "../../../../fixtures/site/state.ts";
import { callAction, chromeEnrolment, enrolled, errorClassOf, fixtureRecipes, grantOver, mcpAt, type McpReply, platformAt, runDaemon, seedAccounts, sourceWith, testEndpoint, watching, withJournal } from "../platform-engine.ts";

type Site = FixtureSite["Service"];

const everyAccount: Grant = { principal: { entry: "stdio", profile: "default" }, selection: { kind: "allAccounts", defaultLevel: "readWrite" }, newTools: "level", known: [], entries: [] };

const temporary = (prefix: string) => mkdtempSync(path.join(process.platform === "win32" ? tmpdir() : "/tmp", prefix));

const isObject = (value: unknown): value is Schema.JsonObject => typeof value === "object" && value !== null && !Array.isArray(value);

const Observation = Schema.Struct({ source: Schema.String, readAt: Schema.Number, attribution: Schema.Json, rows: Schema.optionalKey(Schema.Json) });

const isObservation = Schema.is(Observation);

export type Answer = { readonly result: Schema.Json | undefined; readonly error: Schema.Json | undefined; readonly observation: typeof Observation.Type | undefined };

const answerOf = (reply: McpReply): Answer => {
  const meta = reply.result?.["_meta"];
  const observation = isObject(meta) ? meta["ownmcp/observation"] : undefined;
  return { result: reply.result?.["structuredContent"], error: errorClassOf(reply), observation: isObservation(observation) ? observation : undefined };
};

export const field = (value: Schema.Json | undefined, name: string) => (isObject(value) ? value[name] : undefined);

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

type Rule = { readonly matches: (method: string, url: URL) => boolean; readonly answer: (forward: () => Promise<Response>, url: URL) => Response | Promise<Response> };

export const rewritten = (change: (body: Schema.JsonObject) => Schema.JsonObject) => async (forward: () => Promise<Response>) => {
  const reply = await forward();
  const body: unknown = await reply.json();
  if (!isObject(body)) throw new Error("The site answered no JSON object.");
  return Response.json(change(body), { status: reply.status });
};

const frontOver = (origin: string) => {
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
      return rules.find((rule) => rule.matches(request.method, url))?.answer(forward, url) ?? forward();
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

export const heldOnce = (matches: Rule["matches"]) => {
  const reached = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  let taken = false;
  const rule: Rule = {
    matches: (method, url) => !taken && matches(method, url),
    answer: async (forward) => {
      taken = true;
      const reply = await forward();
      const body = await reply.arrayBuffer();
      reached.resolve();
      await released.promise;
      return new Response(body, { status: reply.status, headers: reply.headers });
    },
  };
  const reachedBy = (call: Promise<unknown>) =>
    Promise.race([
      reached.promise,
      call.then(() => {
        throw new Error("The call ended before its request reached the site.");
      }),
    ]);
  return { rule, reachedBy, release: () => released.resolve() };
};

const engineAt = async (root: string, accounts: ReadonlyArray<string>) => {
  const directory = temporary("ownmcp-fixture-endpoint-");
  const watch = watching();
  const chrome = chromeEnrolment(root, sourceWith(accounts.map((account) => enrolled(account))), watch.instrument, fixtureRecipes);
  const target = testEndpoint(directory);
  const daemon = runDaemon(platformAt(root).place, target, undefined, chrome.enrolment);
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
}

const engineOn = async (site: Site, root: string, { accounts = ["a"] }: Options, stopSite: () => Promise<void>) => {
  await seedAccounts(root, accounts);
  let running = await engineAt(root, accounts);
  return {
    engine: {
      site,
      root,
      stopSite,
      call: async (tool: string, input: { readonly [key: string]: Schema.Json }, account = "a") => answerOf(await running.client.called(tool, { account, ...input })),
      sent: async <A>(work: () => Promise<A>) => {
        const before = await countsAt(site);
        const value = await work();
        const after = await countsAt(site);
        const requests: Sent = Object.fromEntries(operations.flatMap((operation, index) => (after.api[index] === before.api[index] ? [] : [[operation, (after.api[index] ?? 0) - (before.api[index] ?? 0)]])));
        return { value, requests, proved: after.session > before.session };
      },
      chromeStarts: () => running.watch.watched().length,
      outcomes: () => withJournal(root, "retained", (journal) => Effect.map(journal.claims, (claims) => claims.flatMap(({ operation, outcome }) => (operation === "sendMessage" || operation === "transportWrite" ? [outcome] : [])))),
      spent: async (account = "a") => {
        const { limits } = Schema.decodeUnknownSync(LimitRows)(await callAction(running.target, "limit show", { account }));
        return Object.fromEntries(limits.map(({ key, name, spent }) => [name === null ? key : `${key} ${name}`, spent]));
      },
      limitReads: async (limit: number, account = "a") => {
        const { limits } = Schema.decodeUnknownSync(LimitRows)(await callAction(running.target, "limit show", { account }));
        const row = limits.find(({ key, name }) => key === "class" && name === "read");
        if (row === undefined) throw new Error(`limit show lists no read class for ${account}.`);
        await callAction(running.target, "limit set", { account, key: "class", name: "read", limit, expectedRevision: row.configured.revision });
      },
      restart: async () => {
        await running.stop();
        running = await engineAt(root, accounts);
      },
    },
    stop: () => running.stop(),
  };
};

export type Engine = Awaited<ReturnType<typeof engineOn>>["engine"];

const composedOver = async <A>(options: Options, fronted: boolean, use: (engine: Engine, front: Front | undefined) => Promise<A>) => {
  const ports = fronted ? { ...fixedPorts, origin: 0 } : fixedPorts;
  const runtime = ManagedRuntime.make(Layer.merge(layerWith({ ports }), Logger.layer([])));
  const root = temporary("ownmcp-fixture-");
  try {
    const site = await runtime.runPromise(FixtureSite);
    const front = fronted ? frontOver(site.origin) : undefined;
    try {
      const { engine, stop } = await engineOn(site, root, options, () => runtime.dispose());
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
