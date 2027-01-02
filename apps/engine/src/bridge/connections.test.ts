import { describe, expect, onTestFinished, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { HostedExecutor } from "@ownmcp.dev/core/executor";
import { Admitted } from "@ownmcp.dev/core/journal";
import { Effect, Exit, Layer, Result, type Schema, Scope, Stream } from "effect";
import { chatBridge, savedSession } from "../../../../fixtures/chat/bridge.ts";
import { startService } from "../../../../fixtures/chat/service.ts";
import { bridgedEngine } from "../../test/bridge/bridged-engine.ts";
import { bridge } from "../../test/bridge/library.ts";
import { pooled } from "../../test/bridge/pooled.ts";
import { readingRoute } from "../../test/bridge/probe-bridge.ts";
import { linesOf, settled } from "../../test/bridge/worker.ts";
import { isolatedEnvironment, scratch, stopPid } from "../../test/harness.ts";
import { callAction } from "../../test/platform-engine.ts";
import { withdrawal } from "../../test/stand-in-registry.ts";
import { layerBridgeList } from "./connections.ts";
import { type BridgeConnections, bridgeLease } from "./host.ts";
import { limits } from "./limits.ts";
import { Development } from "./own-bridges.ts";
import { Bridges } from "./stops.ts";

type Engine = Awaited<ReturnType<typeof bridgedEngine>>;

const firstOf = ({ accounts: [first = ""] }: Pick<Engine, "accounts">) => first;

const echoed = ({ connections }: Pick<Engine, "connections">, account: string, name = "echo", input: Schema.Json = 1) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.flatMap(connections.connection(account), ({ operations }) => {
        const own = operations?.[name];
        return own?.effect === "read" ? own.run(input) : Effect.die(new Error(`no read ${name}`));
      }),
    ).pipe(Effect.match({ onSuccess: (answer) => answer, onFailure: ({ _tag }) => _tag })),
  );

const textOf = (session: ReadonlyMap<string, Uint8Array>) => ({ format: 2, keys: Object.fromEntries([...session].map(([key, value]) => [key, new TextDecoder().decode(value)])) });

const startsIn = (lines: ReadonlyArray<string>) => lines.filter((line) => line.startsWith("start "));

const stateOf = async ({ connections }: Pick<Engine, "connections">, account: string) => (await Effect.runPromise(connections.health(account)))?.state;

const hosted = <A, E>(connections: BridgeConnections, account: string, use: (host: NonNullable<HostedExecutor["host"]>) => Effect.Effect<A, E>) =>
  Effect.scoped(Effect.flatMap(Effect.orDie(bridgeLease(chatBridge, connections, account).acquire(`bridge:${bridge}`, { unpaused: Effect.void })), ({ host }) => (host === undefined ? Effect.die(new Error("no host")) : use(host))));

describe("an account of a bridge in a running engine", () => {
  test("reads and writes in one worker, which outlives each call", async () => {
    const scope = Scope.makeUnsafe();
    onTestFinished(() => Effect.runPromise(Scope.close(scope, Exit.void)));
    const service = await Effect.runPromise(Scope.provide(startService({ token: "token-1" }), scope));
    const engine = await bridgedEngine({ entry: { bridge: "chat", service: new URL(service.reach(new URL("https://chat.invented.example/"))).host }, saved: textOf(savedSession({ token: "token-1", person: "person-1" })) });
    const account = firstOf(engine);
    const before = await stateOf(engine, account);
    const seen = service.play({ _tag: "ChatSeen", chat: "chat-1", kind: "direct", name: "An invented chat" });
    const thread = await Effect.runPromise(hosted(engine.connections, account, (host) => Effect.andThen(seen, host.read({ operation: "getThread", input: { thread: "chat-1" }, account, unpaused: Effect.void }))));
    const claim = "claim-1";
    const sent = await Effect.runPromise(
      hosted(engine.connections, account, (host) => host.write({ operation: "post", input: { thread: "chat-1", content: { text: "An invented text" } }, account, notAfter: Date.now() + 60_000 }).pipe(Effect.provideService(Admitted, { claim, account }))),
    );
    expect({ before, thread, sent, state: await stateOf(engine, account), started: engine.pids().length, running: engine.running().length }).toMatchObject({ before: "disconnected", thread: { name: "An invented chat" }, sent: { request: claim }, state: "ready", started: 1, running: 1 });
    await engine.stop();
    expect(engine.logs.filter((line) => line.startsWith("bridge worker"))).toEqual([`bridge worker of account ${account} ended: ended`]);
  }, 60_000);

  test("is busy while its queue is full, and the other account is free", async () => {
    const engine = await bridgedEngine({ integrations: [bridge, bridge] });
    const [full = "", free = ""] = engine.accounts;
    const calls = Array.from({ length: limits.callsAtOnce }, () => echoed(engine, full, "slow"));
    const isFull = await settled(() => engine.connections.busy(full) !== undefined);
    const other = engine.connections.busy(free);
    await Promise.all(calls);
    expect({ isFull, other, after: engine.connections.busy(full) }).toEqual({ isFull: true, other: undefined, after: undefined });
  }, 60_000);

  test("loses its worker by a disconnect, and no call starts a new one", async () => {
    const engine = await bridgedEngine();
    const account = firstOf(engine);
    const first = await echoed(engine, account);
    await engine.act("account disconnect", account);
    const left = engine.running();
    expect({ first, left, next: await echoed(engine, account), started: engine.pids().length, state: await stateOf(engine, account), folder: existsSync(engine.privateFolderOf(account)) }).toEqual({ first: 1, left: [], next: "SessionUnavailable", started: 1, state: "disconnected", folder: true });
  }, 60_000);

  test("loses its worker by a pause, keeps its session, and starts again after it", async () => {
    const engine = await bridgedEngine();
    const account = firstOf(engine);
    await echoed(engine, account, "add", { key: "token", add: "one" });
    await engine.act("account pause", account);
    const isGone = await settled(() => engine.running().length === 0);
    await engine.act("account resume", account);
    expect({ isGone, keys: await echoed(engine, account, "keys"), started: engine.pids().length }).toEqual({ isGone: true, keys: ["end", "token"], started: 2 });
  }, 60_000);

  test("has its session on the disk after the end of the engine", async () => {
    const engine = await bridgedEngine();
    const account = firstOf(engine);
    await echoed(engine, account, "add", { key: "token", add: "one" });
    await engine.stop();
    expect(await engine.sessionOf(account)).toEqual({ format: 2, site: "", keys: { end: "saved", token: "one" } });
  }, 60_000);

  test("loses its session on the disk by a disconnect, and the other account keeps its own", async () => {
    const engine = await bridgedEngine({ integrations: [bridge, bridge], saved: { format: 2, keys: { token: "one" } } });
    const [gone = "", kept = ""] = engine.accounts;
    await echoed(engine, gone);
    await engine.act("account disconnect", gone);
    await engine.stop();
    expect([await engine.sessionOf(gone), await engine.sessionOf(kept)]).toEqual([{ keys: {} }, { format: 2, site: "", keys: { token: "one" } }]);
  }, 60_000);

  test("is incompatible with a session of an unknown format, and with a bridge that declares none", async () => {
    const [unknown, undeclared] = await Promise.all([bridgedEngine({ saved: { format: 3, keys: { token: "one" } } }), bridgedEngine({ formats: {} })]);
    const seen = await Promise.all([unknown, undeclared].map(async (engine) => ({ next: await echoed(engine, firstOf(engine)), state: await stateOf(engine, firstOf(engine)), pids: engine.pids() })));
    expect(seen).toEqual([unknown, undeclared].map(() => ({ next: "SessionUnavailable", state: "incompatible", pids: [] })));
  }, 60_000);

  test("runs during its sign-in, and ends with it", async () => {
    const engine = await bridgedEngine();
    const account = "invented-sign-in";
    const during = Effect.scoped(
      Effect.andThen(
        engine.candidates.hold({ account, integration: bridge, bindings: [], folder: account }),
        Effect.promise(async () => ({ answer: await echoed(engine, account), running: engine.running().length })),
      ),
    );
    const held = await Effect.runPromise(Effect.tap(during, () => engine.lease.retire(account)));
    expect({ held, running: engine.running(), next: await echoed(engine, account), started: engine.pids().length }).toEqual({ held: { answer: 1, running: 1 }, running: [], next: "SessionUnavailable", started: 1 });
  }, 60_000);

  test("loses its private folder when it is forgotten, and a site account goes to the browser", async () => {
    const forgotten: string[] = [];
    const engine = await bridgedEngine({ integrations: [bridge, "site"], browser: { forget: (account) => Effect.sync(() => void forgotten.push(account)) } });
    const [account = "", site = ""] = engine.accounts;
    await echoed(engine, account);
    const before = existsSync(engine.privateFolderOf(account));
    await Effect.runPromise(Effect.andThen(engine.lease.forget(account), engine.lease.forget(site)));
    expect({ before, running: engine.running(), folder: existsSync(engine.privateFolderOf(account)), forgotten }).toEqual({ before: true, running: [], folder: false, forgotten: [site] });
  }, 60_000);

  test("keeps the session of a sign-in in memory alone, and the next sign-in begins without it", async () => {
    const engine = await bridgedEngine();
    const account = firstOf(engine);
    await engine.act("account disconnect", account);
    const inSignIn = <A>(work: Effect.Effect<A>) => Effect.runPromise(Effect.scoped(Effect.andThen(engine.candidates.hold({ account, integration: bridge, bindings: [], folder: account }), Effect.ensuring(work, engine.lease.retire(account)))));
    const keysOf = Effect.promise(() => echoed(engine, account, "keys"));
    const first = await inSignIn(Effect.andThen(Effect.promise(() => echoed(engine, account, "add", { key: "token", add: "one" })), Effect.andThen(engine.lease.rest(account), keysOf)));
    const second = await inSignIn(keysOf);
    await engine.stop();
    expect({ first, second, saved: await engine.sessionOf(account) }).toEqual({ first: ["token", "end"], second: [], saved: { keys: {} } });
  }, 60_000);

  test("loses its private folder with the class browser", async () => {
    const engine = await bridgedEngine();
    const account = firstOf(engine);
    await echoed(engine, account);
    await engine.act("account disconnect", account);
    const deleting = (name: "browser" | "capture") => callAction(engine.endpoint, "account delete-data", { account, classes: [name] });
    const before = { answer: await deleting("capture"), folder: existsSync(engine.privateFolderOf(account)) };
    const after = { answer: await deleting("browser"), folder: existsSync(engine.privateFolderOf(account)) };
    expect({ before, after }).toMatchObject({
      before: { answer: { classes: [{ name: "capture", result: "erased" }, { name: "mirror", result: "retained" }, { name: "browser", result: "retained" }] }, folder: true },
      after: { answer: { classes: [{ name: "browser", result: "erased" }, { name: "mirror", result: "retained" }] }, folder: false },
    });
  }, 60_000);

  test("loses its session by a disconnect also without its private folder", async () => {
    const engine = await bridgedEngine({ saved: { format: 2, keys: { token: "one" } } });
    const account = firstOf(engine);
    await engine.act("account disconnect", account);
    await engine.stop();
    expect({ session: await engine.sessionOf(account), folder: existsSync(engine.privateFolderOf(account)) }).toEqual({ session: { keys: {} }, folder: false });
  }, 60_000);

  test("loses its session by a disconnect also when its bridge is no longer there", async () => {
    const engine = await bridgedEngine({ integrations: ["gone-bridge"], saved: { format: 2, keys: { token: "one" } } });
    const account = firstOf(engine);
    mkdirSync(engine.privateFolderOf(account), { recursive: true });
    await engine.act("account disconnect", account);
    await engine.stop();
    expect(await engine.sessionOf(account)).toEqual({ keys: {} });
  }, 60_000);
});

test.each([false, true])("a folder counts as a bridge in a development run alone (%s)", async (isDevelopment) => {
  const root = scratch("listed-folders");
  mkdirSync(path.join(root, "folder-bridges", "site"), { recursive: true });
  writeFileSync(path.join(root, "folder-bridges", "site", "bridge.ts"), "export default null;");
  const listed = Effect.map(Bridges, ({ ids }) => [...ids]).pipe(Effect.provide(Layer.provide(layerBridgeList(root), Layer.succeed(Development)(isDevelopment))));
  expect(await Effect.runPromise(listed)).toEqual(isDevelopment ? ["site"] : []);
});

describe("a bridge with two routes", () => {
  test("sends on the route that its file declares for it, and gets no write on the other one", async () => {
    const wrote = async (change?: Parameters<typeof pooled>[1]) => {
      const { pool, notes } = await pooled({}, change);
      const port = { ...pool, connection: (account: string) => Effect.map(pool.connection(account), (calls) => ({ ...calls, events: Stream.empty })) };
      const post = hosted(port, "a", (host) => Effect.result(host.write({ operation: "post", input: { thread: "chat-1", content: { text: "An invented text" } }, account: "a", notAfter: Date.now() + 60_000 }).pipe(Effect.provideService(Admitted, { claim: "claim-1", account: "a" }))));
      const answer = await Effect.runPromise(post);
      return { answer: Result.isSuccess(answer) ? answer.success : answer.failure, sent: notes().filter((note) => note.startsWith("sent")) };
    };
    expect(await Promise.all([wrote(), wrote((account) => ({ ...account, route: readingRoute }))])).toMatchObject([
      { answer: { request: "claim-1" }, sent: ["sent An invented text"] },
      { answer: { _tag: "Rejected", error: "RequestDenied" }, sent: [] },
    ]);
  }, 60_000);
});

describe("the end of the engine", () => {
  test("leaves no worker of two accounts, and ends them beside the browser", async () => {
    const seen: number[] = [];
    let count = () => 0;
    const engine = await bridgedEngine({
      integrations: [bridge, bridge],
      browserEnds: Effect.sync(() => void seen.push(count())),
    });
    count = () => engine.running().length;
    for (const account of engine.accounts) {
      mkdirSync(engine.privateFolderOf(account), { recursive: true });
      writeFileSync(path.join(engine.privateFolderOf(account), "slow-end"), "");
    }
    expect(await Promise.all(engine.accounts.map((account) => echoed(engine, account)))).toEqual([1, 1]);
    await engine.stop();
    expect({ seen, running: engine.running(), ends: engine.notes().filter((note) => note === "end Success").length }).toEqual({ seen: [2], running: [], ends: 2 });
  }, 60_000);
});

describe("a withdrawal in the registry", () => {
  test("ends the worker of its bridge, stops each call, and lets it run again once it is gone", async () => {
    const engine = await bridgedEngine();
    const account = firstOf(engine);
    const first = await echoed(engine, account);
    engine.registry.publish([], [withdrawal("1.0.0", "1.0.0", bridge)]);
    await engine.refresh();
    const stopped = { running: engine.running(), next: await echoed(engine, account), started: engine.pids().length };
    engine.registry.publish([]);
    await engine.refresh();
    expect({ first, stopped, again: await echoed(engine, account) }).toEqual({ first: 1, stopped: { running: [], next: "SessionUnavailable", started: 1 }, again: 1 });
  }, 60_000);
});

describe("a bridge from a folder", () => {
  const notes = "invented-notes";
  const planted = () => {
    const mark = path.join(scratch("folder-bridge"), "mark");
    const source = `import { probeBridge } from ${JSON.stringify(path.join(import.meta.dir, "../../test/bridge/probe-bridge.ts"))};\nexport default probeBridge(${JSON.stringify(mark)});\n`;
    return { folders: { [notes]: source, [bridge]: source }, starts: () => startsIn(linesOf(mark)) };
  };

  test("answers in an engine that started with --dev, and never replaces a bridge of the release", async () => {
    const { folders, starts } = planted();
    const engine = await bridgedEngine({ integrations: [notes, bridge], development: true, folders });
    const [own = "", released = ""] = engine.accounts;
    const answers = [await echoed(engine, own), await echoed(engine, released)];
    expect({ answers, folder: starts(), release: startsIn(engine.notes()) }).toEqual({ answers: [1, 1], folder: [`start ${own}`], release: [`start ${released}`] });
  }, 60_000);

  test("loses its session on the disk by a disconnect, as one of the release does", async () => {
    const engine = await bridgedEngine({ integrations: [notes], development: true, folders: planted().folders, saved: { format: 2, keys: { token: "one" } } });
    const account = firstOf(engine);
    const before = await echoed(engine, account, "keys");
    await engine.act("account disconnect", account);
    await engine.stop();
    expect({ before, after: await engine.sessionOf(account) }).toEqual({ before: ["token"], after: { keys: {} } });
  }, 60_000);

  test("is incompatible in every other engine, and starts no process", async () => {
    const engine = await bridgedEngine({ integrations: [notes], folders: planted().folders });
    const account = firstOf(engine);
    expect({ next: await echoed(engine, account), state: await stateOf(engine, account), pids: engine.pids() }).toEqual({ next: "SessionUnavailable", state: "incompatible", pids: [] });
  }, 60_000);

  test.each([
    [["daemon"], "off"],
    [["daemon", "--dev"], "on"],
    [["daemon", "--supervised"], "off"],
    [["daemon", "--supervised", "--dev"], "on"],
  ] as const)("depends on the command line alone: %j", async (args, expected) => {
    const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "../../test/bridge/development-engine.ts"), ...args], { env: isolatedEnvironment(), stdin: "pipe", stdout: "ignore", stderr: "pipe" });
    onTestFinished(() => stopPid(child.pid));
    let log = "";
    for await (const part of child.stderr.pipeThrough(new TextDecoderStream())) {
      log += part;
      if (/folder bridges o(?:n|ff)/u.test(log)) break;
    }
    expect(/folder bridges (\w+)/u.exec(log)?.[1]).toBe(expected);
  }, 60_000);
});
