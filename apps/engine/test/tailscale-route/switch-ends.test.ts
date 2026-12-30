import { afterEach, describe, expect, test } from "bun:test";
import path from "node:path";
import { Context, Effect, Fiber, Layer } from "effect";
import { ShellControl } from "../../src/supervised.ts";
import { ServeHost } from "../../src/tailscale-route/serve/host.ts";
import { layerRouteSwitch, RouteDriven, RouteSwitch } from "../../src/tailscale-route/serve/switch.ts";
import { isolatedEnvironment, run, scratch } from "../harness.ts";
import { lines, readyEndpoint } from "../engine-lines.ts";
import { forget, hear } from "../process-errors.ts";
import { gate } from "../registered-accounts.ts";
import { cliChild, testEngine, testEngineOf } from "../platform-engine.ts";
import { host, onEnd, until } from "./harness.ts";
import { standInHost } from "./stand-in-host.ts";
import { closeSwitched, endsInTime, savedAt, type Switched, switchedAt } from "./switched.ts";
import { emptyStatus, freed, isAlive, lastOf, listenersLeft, mappingsLeft, nextOf, type StandInTailscale, standInTailscale, statusOn, statusWith } from "./tailscale.ts";

afterEach(closeSwitched);

const areEnded = async (tailscale: StandInTailscale) => {
  const isEnded = () => tailscale.calls().every(({ pid }) => !isAlive(pid));
  await until(isEnded, 10_000).catch(() => undefined);
  return isEnded();
};

const servePid = (tailscale: StandInTailscale) => tailscale.calls("serve").at(-1)?.pid ?? 0;

const reachedOn = async (port: number, clientPort: number) => {
  await freed(port);
  let reached = 0;
  const server = Bun.serve({ hostname: "127.0.0.1", port, fetch: () => ((reached += 1), new Response("secret")) });
  const answers = [];
  for (let sent = 0; sent < 3; sent++) answers.push(await fetch(`http://127.0.0.1:${clientPort}/mcp`, { keepalive: false }).then(({ status }) => status, () => "refused"));
  await server.stop(true);
  return { reached, answers };
};

describe("an ordinary end removes the mapping", () => {
  const ends: ReadonlyArray<readonly [string, (engine: Switched) => Promise<unknown>]> = [
    ["the switch-off", (engine) => engine.turn(false)],
    ["the end of tailscale serve", async ({ tailscale }) => process.kill(servePid(tailscale), "SIGKILL")],
    ["the end of the desktop app", (engine) => engine.stopAlone()],
  ];

  test.each(ends)("%s, and another program on the freed port gets no request", async (_, end) => {
    const engine = await switchedAt();
    const { tailscale } = engine;
    const { own, port } = await engine.ready();
    const before = Object.keys(await tailscale.mappings());
    const pid = servePid(tailscale);
    tailscale.set({ hangs: ["serve"] });
    await end(engine);
    await until(() => !isAlive(pid), 10_000).catch(() => undefined);
    expect({ before, mappings: await mappingsLeft(tailscale) }).toEqual({ before: ["Foreground"], mappings: {} });
    await engine.stop();
    expect(await reachedOn(own, port)).toEqual({ reached: 0, answers: ["refused", "refused", "refused"] });
  });

  test("a tailscale serve that ended starts again at once behind a new prefix, and the assistant stays signed in", async () => {
    const engine = await switchedAt({ host: { waits: { watchEvery: "10 minutes" } } });
    const first = await engine.ready();
    const { access } = await engine.signedIn();
    process.kill(servePid(engine.tailscale), "SIGKILL");
    await until(() => engine.tailscale.calls("serve").length === 2, 20_000).catch(() => undefined);
    const served = engine.tailscale.calls("serve").length;
    if (served === 2) await engine.reaches("ready");
    const second = served === 2 ? await engine.live() : undefined;
    expect({ served, samePrefix: first.prefix === second?.prefix, listed: second === undefined ? 0 : await engine.list(access) }).toEqual({ served: 2, samePrefix: false, listed: 200 });
  });

  test.skipIf(process.platform === "win32")("a killed engine, once its supervisor signals the process group, and the command line switches the route before", async () => {
    const tailscale = standInTailscale();
    const env = { ...isolatedEnvironment(), OWNMCP_STAND_IN_TAILSCALE: tailscale.folder };
    const engine = Bun.spawn([process.execPath, ...testEngineOf(path.join(import.meta.dir, "serving-engine.ts")), "daemon", "--supervised"], { env, stdin: "pipe", stdout: "pipe", stderr: "pipe", detached: true });
    void hear("engine", engine.stderr);
    const signal = () => {
      try {
        process.kill(-engine.pid, "SIGKILL");
      } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) throw error;
      }
    };
    onEnd(async () => (signal(), forget()));
    await readyEndpoint(lines(engine.stdout));
    const route = (on: boolean) => cliChild(env, ["tailscale", "route", "--on", String(on)]);
    const first = await route(true);
    let shown = await cliChild(env, ["tailscale", "show"]);
    for (; !JSON.stringify(shown.output).includes('"ready"'); await Bun.sleep(50)) shown = await cliChild(env, ["tailscale", "show"]);
    const session = await tailscale.session();
    const doctor = await run([process.execPath, ...testEngine, "doctor"], { env });
    process.kill(engine.pid, "SIGKILL");
    await engine.exited;
    signal();
    const isEnded = await areEnded(tailscale);
    const target = new URL(session?.target ?? "");
    expect({ switched: [first.exitCode, first.output], shown: shown.output, doctor: [doctor.exitCode, /tailscale|private network/i.test(doctor.stdout)], isEnded, mappings: await mappingsLeft(tailscale), ...(await reachedOn(Number(target.port), session?.port ?? 0)) }).toEqual({
      switched: [0, expect.objectContaining({ on: true })],
      shown: expect.objectContaining({ on: true, state: "ready" }),
      doctor: [0, false],
      isEnded: true,
      mappings: {},
      reached: 0,
      answers: ["refused", "refused", "refused"],
    });
  });
});

test("a switch-off after the device changed its network says that it could not confirm the withdrawal, and settles at a later read", async () => {
  const engine = await switchedAt({ host: { waits: { watchEvery: "10 minutes", withdrawnWithin: "300 millis" } } });
  await engine.ready();
  engine.tailscale.status(statusWith({ CurrentTailnet: { StableID: "secret-other-device" } }));
  const first = await engine.turn(false);
  expect({ first: first.state, later: (await engine.reaches("off")).observation?.outcome, mappings: await mappingsLeft(engine.tailscale) }).toEqual({ first: "withdrawal_unverified", later: "withdrawn", mappings: {} });
});

describe("a tailscale that never answers", () => {
  const never = { answerWithin: "10 minutes" } as const;

  test("holds up no switch-off before the mapping", async () => {
    const engine = await switchedAt({ host: { waits: never } });
    const { tailscale } = engine;
    tailscale.set({ hangs: ["status", "mappings"] });
    const starting = engine.turn(true);
    await until(() => tailscale.calls().length === 1, 30_000);
    const inTime = await endsInTime(() => engine.turn(false));
    const isEnded = await areEnded(tailscale);
    tailscale.set({ hangs: [] });
    await starting;
    expect({ inTime, isEnded, shown: await engine.show(), served: tailscale.calls("serve") }).toEqual({ inTime: true, isEnded: true, shown: { on: false, state: "off", captive: "unchecked" }, served: [] });
  });

  test("holds up no switch-off of a ready route, whose mapping is gone and whose port refuses until a read shows it", async () => {
    const engine = await switchedAt({ host: { waits: { ...never, withdrawnWithin: "300 millis" } } });
    const { tailscale } = engine;
    const { own, prefix } = await engine.ready();
    tailscale.set({ hangs: ["status", "mappings"] });
    const inTime = await endsInTime(() => engine.turn(false));
    const { on, state, next } = await engine.show();
    const during = [(await fetch(`http://127.0.0.1:${own}/${prefix}/mcp`, { keepalive: false, headers: { host } })).status, await mappingsLeft(tailscale), isAlive(servePid(tailscale))];
    tailscale.set({ hangs: [] });
    const after = await engine.reaches("off");
    expect({ inTime, shown: [on, state, next], during, after: after.observation?.outcome }).toEqual({ inTime: true, shown: [false, "withdrawal_unverified", nextOf("withdrawal_unverified")], during: [503, {}, false], after: "withdrawn" });
  });

  test.each([
    ["before the mapping", false, ["status", "mappings"]],
    ["in tailscale serve", false, ["serve"]],
    ["while the route is ready", true, ["status", "mappings"]],
  ] as const)("holds up no stop of the engine %s, and leaves no process and no mapping", async (_, isReady, hangs) => {
    const engine = await switchedAt({ host: { waits: { ...never, heldFor: "10 minutes" } } });
    const { tailscale } = engine;
    if (isReady) await engine.ready();
    const before = tailscale.calls().length;
    tailscale.set({ hangs });
    const switching = isReady ? Promise.resolve() : engine.turn(true).catch(() => undefined);
    await until(() => tailscale.calls().slice(before).some(({ command }) => command === hangs[0]), 30_000);
    const inTime = await endsInTime(engine.stopAlone);
    const isEnded = await areEnded(tailscale);
    tailscale.set({ hangs: [] });
    await switching;
    expect({ inTime, isEnded, mappings: await mappingsLeft(tailscale) }).toEqual({ inTime: true, isEnded: true, mappings: {} });
  });
});

describe("until a read shows the mapping gone", () => {
  const instancePath = "/.well-known/ownmcp/instance";

  test("a switch-off shows the state stopping without an address, and each request gets 503", async () => {
    const engine = await switchedAt({ host: { waits: { answerWithin: "10 minutes", withdrawnWithin: "10 minutes" } } });
    const { own, prefix } = await engine.ready();
    engine.tailscale.set({ hangs: ["status", "mappings"] });
    const switching = engine.turn(false);
    const { on, state, next, address } = await lastOf(engine.show, (shown) => !shown.on);
    const during = [await statusOn(own, `/${prefix}/mcp`), await statusOn(own, `/${prefix}${instancePath}`)];
    const still = (await engine.show()).state;
    engine.tailscale.set({ hangs: [] });
    expect({ shown: [on, state, next, address], during, still, after: (await switching).state }).toEqual({ shown: [false, "stopping", nextOf("stopping"), undefined], during: [503, 503], still: "stopping", after: "off" });
  });

  test("the first read of stopping finds a listener that refuses, before the driver notices the switch-off", async () => {
    const noticed = gate();
    let isReady = false;
    const engine = await switchedAt({ held: { driven: (driven) => ({ ...driven, after: (turn) => Effect.andThen(driven.after(turn), Effect.suspend(() => (isReady ? noticed.wait : Effect.void))) }) } });
    onEnd(async () => noticed.open());
    const { own, prefix } = await engine.ready();
    isReady = true;
    const read = async () => [await statusOn(own, `/${prefix}/mcp`), await statusOn(own, `/${prefix}${instancePath}`)];
    const before = await read();
    const switching = engine.turn(false);
    const { state } = await lastOf(engine.show, (shown) => !shown.on);
    const during = await read();
    noticed.open();
    expect({ before, state, during, after: (await switching).state }).toEqual({ before: [403, 200], state: "stopping", during: [503, 503], after: "off" });
  });

  test("a switch-off that lands while the listener opens starts no tailscale serve, and the listener closes", async () => {
    const opened = gate();
    let instance = () => Promise.resolve<number | string>("unopened");
    const engine = await switchedAt({
      held: {
        open: (open) => (route) =>
          Effect.tap(open(route), ({ port }) => {
            instance = () => statusOn(port, `/${route.place.prefix}${instancePath}`);
            return opened.wait;
          }),
      },
    });
    onEnd(async () => opened.open());
    const starting = engine.turn(true);
    await opened.reached;
    const before = await instance();
    const stopping = engine.turn(false);
    const { state } = await lastOf(engine.show, (shown) => !shown.on);
    opened.open();
    const [, { state: after }] = await Promise.all([starting, stopping]);
    expect({ before, state, after, served: engine.tailscale.calls("serve").length, instance: await instance(), listeners: await listenersLeft() }).toEqual({ before: 200, state: "stopping", after: "off", served: 0, instance: "refused", listeners: [] });
  });

  test("a switch-off is shown only once the listener refuses, and a new switch-on names no address that refuses", async () => {
    const refusing = gate();
    const address = `https://${host}/mcp`;
    const layer = layerRouteSwitch(savedAt(scratch("switch-order"))).pipe(Layer.provide(Layer.mergeAll(Layer.succeed(ServeHost)(standInHost(scratch("switch-order"))), Layer.succeed(ShellControl)({ ...ShellControl.defaultValue(), present: true }))));
    const seen = Effect.gen(function* () {
      const context = yield* Layer.build(layer);
      const [driven, held] = [Context.get(context, RouteDriven), Context.get(context, RouteSwitch)];
      const { turn } = yield* driven.wanted;
      const on = yield* Effect.forkChild(held.turn(true));
      yield* driven.after(turn);
      yield* driven.refusedBy(refusing.wait);
      yield* driven.reach("ready", turn + 1, address);
      yield* Fiber.join(on);
      const off = yield* Effect.forkChild(held.turn(false));
      yield* Effect.promise(() => refusing.reached);
      const before = yield* held.shown;
      refusing.open();
      yield* driven.after(turn + 1);
      const after = yield* held.shown;
      const again = yield* Effect.forkChild(held.turn(true));
      yield* driven.after(turn + 2);
      const later = yield* held.shown;
      yield* driven.reach("ready", turn + 3, address);
      yield* Effect.all([Fiber.join(off), Fiber.join(again)]);
      return [before, after, later].map((shown) => [shown.on, shown.state, shown.address]);
    });
    expect(await Effect.runPromise(Effect.scoped(seen))).toEqual([
      [true, "ready", address],
      [false, "stopping", undefined],
      [true, "starting", undefined],
    ]);
  });

  test("a route that closes by itself refuses each request", async () => {
    const engine = await switchedAt({ host: { waits: { withdrawnWithin: "10 minutes" } } });
    const { own, prefix } = await engine.ready();
    engine.tailscale.set({ lingers: true });
    engine.tailscale.status(emptyStatus("NeedsLogin"));
    const during = await lastOf(() => statusOn(own, `/${prefix}/mcp`), (status) => status === 503);
    engine.tailscale.set({ lingers: false });
    expect({ during, after: (await engine.reaches("signed_out")).state }).toEqual({ during: 503, after: "signed_out" });
  });
});

test.each([
  ["an answer", { answerWithin: "300 millis" }, "status", "status"],
  ["its mapping", { mappedWithin: "300 millis", heldFor: "100 millis" }, "serve", "mapping"],
] as const)("a tailscale that keeps %s back is given up after its limit", async (_, waits, command, phase) => {
  const engine = await switchedAt({ host: { waits } });
  engine.tailscale.set({ hangs: [command] });
  const switching = engine.turn(true).catch(() => undefined);
  const { state, observation } = await engine.reaches("connection_unavailable");
  engine.tailscale.set({ hangs: [] });
  await switching;
  expect({ state, phase: observation?.phase }).toEqual({ state: "connection_unavailable", phase });
});
