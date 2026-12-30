import { afterEach, describe, expect, test } from "bun:test";
import type { RouteState } from "@ownmcp.dev/contracts/tailscale";
import { Effect, Option } from "effect";
import { scratch } from "../harness.ts";
import { host } from "./harness.ts";
import { registeredIn } from "./served.ts";
import { owner } from "./sign-in.ts";
import { standInHost } from "./stand-in-host.ts";
import type { Mappings } from "./stand-in-state.ts";
import { closeSwitched, type Switched, switchedAt } from "./switched.ts";
import { emptyStatus, forwarding, listenersLeft, mappingsLeft, nextOf, standInTailscale, type StatusChange, statusWith } from "./tailscale.ts";

afterEach(closeSwitched);

const otherSession = async (engine: Switched, id: string) => {
  for (const from = performance.now(); performance.now() - from < 30_000; await Bun.sleep(10)) {
    const session = await engine.tailscale.session();
    if (session !== undefined && session.id !== id && (await engine.show()).state === "ready") return engine.live();
  }
  throw new Error("No new session came.");
};

const named = "secret-desk.secret-net.ts.net";

describe("what Tailscale says about this device", () => {
  test("names each state that keeps the route shut with its next step, starts no tailscale serve, and goes on by itself", async () => {
    const tailscale = standInTailscale();
    let isInstalled = true;
    const { command } = standInHost(tailscale.folder);
    const engine = await switchedAt({ tailscale, host: { command: Effect.suspend(() => (isInstalled ? command : Effect.succeed(Option.none()))) } });
    const tagged = { Self: { UserID: 1002, Tags: ["tag:server"] }, User: { "1002": { ID: 1002, LoginName: "tagged-devices", DisplayName: "Tagged Devices" } } };
    const states: ReadonlyArray<readonly [RouteState, unknown]> = [
      ["signed_out", emptyStatus("NeedsLogin")],
      ["not_running", statusWith({ BackendState: "Stopped" })],
      ["needs_approval", emptyStatus("NeedsMachineAuth")],
      ["not_running", emptyStatus("NoState")],
      ["tagged", statusWith(tagged)],
      ["https_off", statusWith({ CertDomains: null })],
      ["incomplete", statusWith({ User: null })],
      ["https_off", statusWith({ CurrentTailnet: { MagicDNSEnabled: false } })],
      ["incomplete", statusWith({ Self: { ID: "" } })],
    ];
    await engine.turn(true);
    await engine.reaches("ready");
    const seen = [];
    for (const [state, document] of states) {
      tailscale.status(document);
      const { next, address, observation } = await engine.reaches(state);
      seen.push([state, next, address, observation?.outcome, (await tailscale.session()) === undefined, (await listenersLeft()).length]);
    }
    isInstalled = false;
    seen.push([(await engine.reaches("not_installed")).next]);
    isInstalled = true;
    tailscale.status(statusWith());
    const back = await engine.reaches("ready");
    expect({ seen, back: back.state, served: tailscale.calls("serve").length }).toEqual({ seen: [...states.map(([state]) => [state, nextOf(state), undefined, state, true, 0]), [nextOf("not_installed")]], back: "ready", served: 2 });
  });

  test("a status without a login or without a device closes the route and leaves every registration as it is", async () => {
    const engine = await switchedAt();
    await engine.ready();
    const [one, two] = [await engine.signedIn(), await engine.signedIn()];
    for (const document of [statusWith({ User: null }), statusWith({ User: { "1001": { ID: 1001, LoginName: "", DisplayName: "Owner" } } }), statusWith({ Self: { ID: "" } }), statusWith({ CurrentTailnet: { StableID: "" } })]) {
      engine.tailscale.status(document);
      await engine.reaches("incomplete");
      engine.tailscale.status(statusWith());
      await engine.reaches("ready");
    }
    await engine.live();
    expect({ access: [await engine.list(one.access), await engine.list(two.access)], refreshed: (await engine.refresh(one.id, one.refresh)).status }).toEqual({ access: [200, 200], refreshed: 200 });
  });

  test.each<readonly [string, StatusChange]>([
    ["network", { CurrentTailnet: { StableID: "secret-other-device" } }],
    ["device", { Self: { ID: "secret-other-node" } }],
    ["person", { Self: { UserID: 1003 }, User: { "1003": { ID: 1003, LoginName: owner.login, DisplayName: "Owner" } } }],
    ["login", { User: { "1001": { ID: 1001, LoginName: "secret-second@example.com", DisplayName: "Owner" } } }],
    ["name", { host: named }],
  ])("another %s ends every sign-in, also after the first owner is back", async (_, change) => {
    const engine = await switchedAt();
    const first = await engine.ready();
    const { access } = await engine.signedIn();
    const before = await engine.list(access);
    engine.tailscale.status(statusWith(change));
    const { id } = await otherSession(engine, first.id);
    engine.tailscale.status(statusWith());
    await otherSession(engine, id);
    expect([before, await engine.list(access)]).toEqual([200, 401]);
  });

  test("a name that changed while the engine was away ends the sign-ins at the next start", async () => {
    const root = scratch("switch-renamed");
    const tailscale = standInTailscale();
    const engine = await switchedAt({ root, tailscale });
    await engine.ready();
    const { access } = await engine.signedIn();
    await engine.stop();
    tailscale.status(statusWith({ host: named }));
    const renamed = await switchedAt({ root, tailscale, time: engine.time });
    const { address } = await renamed.reaches("ready");
    await renamed.stop();
    tailscale.status(statusWith());
    const next = await switchedAt({ root, tailscale, time: engine.time });
    await next.reaches("ready");
    await next.live();
    expect({ address, passed: await next.list(access) }).toEqual({ address: `https://${named}/mcp`, passed: 401 });
  });

  test("an assistant whose sign-in was interrupted goes on with its registration after the engine is back", async () => {
    const root = scratch("switch-interrupted");
    const tailscale = standInTailscale();
    const engine = await switchedAt({ root, tailscale });
    await engine.ready();
    const id = await engine.register();
    await engine.authorize(id);
    await engine.stop();
    const next = await switchedAt({ root, tailscale, time: engine.time });
    await next.reaches("ready");
    await next.live();
    const { access } = await next.signedIn(id);
    const listed = await next.list(access);
    expect({ listed, registrations: registeredIn(await next.action("client list", {})).map(({ clientId }) => clientId) }).toEqual({ listed: 200, registrations: [id] });
  });
});

describe("the other uses of Tailscale Serve on this device", () => {
  const forward: Mappings = { TCP: { "8317": { TCPForward: "127.0.0.1:22" } } };

  test("a forward on another port stays as it is through on and off, and only the two reads and serve are called", async () => {
    const engine = await switchedAt();
    engine.tailscale.background(forward);
    const { target } = await engine.ready();
    const during = await engine.tailscale.mappings();
    await engine.turn(false);
    expect({ during, after: await mappingsLeft(engine.tailscale), calls: [...new Set(engine.tailscale.calls().map(({ args }) => args.join(" ")))].sort() }).toEqual({
      during: { ...forward, Foreground: { [Object.keys(during.Foreground ?? {})[0] ?? ""]: forwarding(target) } },
      after: forward,
      calls: [`serve --https=443 ${target}`, "serve status --json", "status --json --peers=false"],
    });
  });

  test("anything on port 443 before the switch is a conflict, also a forward that looks like ours, and the route opens once it is gone", async () => {
    const engine = await switchedAt();
    const { target } = await engine.ready();
    await engine.turn(false);
    const taken: ReadonlyArray<Mappings> = [forwarding(target), forwarding("http://127.0.0.1:3000"), { TCP: { "443": { TCPForward: "127.0.0.1:8443" } } }, { Foreground: { fedcba9876543210: forwarding(target) } }];
    const seen = [];
    for (const document of taken) {
      engine.tailscale.background(document);
      await engine.turn(true);
      const { state, next } = await engine.reaches("port_taken", "ready", "connection_unavailable");
      seen.push([state, next, await engine.tailscale.mappings(), engine.tailscale.calls("serve").length]);
      await engine.turn(false);
      seen.push([await engine.tailscale.mappings()]);
    }
    await engine.turn(true);
    await engine.reaches("port_taken");
    engine.tailscale.background({});
    expect({ seen, after: (await engine.reaches("ready")).state }).toEqual({ seen: taken.flatMap((document) => [["port_taken", nextOf("port_taken"), document, 1], [document]]), after: "ready" });
  });

  test("a mapping that someone puts on port 443 during the route closes the route and stays, with an edit made meanwhile", async () => {
    const engine = await switchedAt();
    const { own } = await engine.ready();
    const theirs = { ...forwarding("http://127.0.0.1:3000"), ...forward };
    engine.tailscale.background(theirs);
    await engine.reaches("port_taken");
    const edited = { ...theirs, TCP: { ...theirs.TCP, ...forward.TCP, "9000": { TCPForward: "127.0.0.1:9" } } };
    engine.tailscale.background(edited);
    await engine.turn(false);
    expect({ mappings: await engine.tailscale.mappings(), listeners: await listenersLeft(own) }).toEqual({ mappings: edited, listeners: [] });
  });

  test("Funnel on port 443 keeps the route shut, and closes it when it comes later", async () => {
    const engine = await switchedAt();
    const funnel: Mappings = { AllowFunnel: { [`${host}:443`]: true } };
    engine.tailscale.background(funnel);
    await engine.turn(true);
    const before = [(await engine.reaches("funnel_on", "ready")).state, engine.tailscale.calls("serve").length];
    engine.tailscale.background({ AllowFunnel: { [`${host}:8443`]: true } });
    const between = (await engine.reaches("ready")).state;
    engine.tailscale.background(funnel);
    const later = await engine.reaches("funnel_on");
    expect({ before, between, later: later.next, mappings: await engine.tailscale.mappings() }).toEqual({ before: ["funnel_on", 0], between: "ready", later: nextOf("funnel_on"), mappings: funnel });
  });

  test("is not ready while the address answers with another instance or not at all", async () => {
    const tailscale = standInTailscale();
    let answer = Option.some("0123456789abcdef0123456789abcdef");
    const engine = await switchedAt({ tailscale, host: { instanceAt: () => Effect.sync(() => answer), waits: { instanceWithin: "300 millis" } } });
    await engine.turn(true);
    const other = await engine.reaches("unreachable", "ready");
    answer = Option.none();
    await engine.turn(true);
    const none = await engine.reaches("unreachable", "ready");
    expect([other, none].map(({ state, next, address }) => [state, next, address])).toEqual([1, 2].map(() => ["unreachable", nextOf("unreachable"), undefined]));
  });

  test("of two installations the second finds the port taken, and its switch-off leaves the mapping of the first", async () => {
    const tailscale = standInTailscale();
    const [first, second] = [await switchedAt({ tailscale }), await switchedAt({ tailscale })];
    const { access } = await (async () => {
      await first.ready();
      return first.signedIn();
    })();
    const mappings = await tailscale.mappings();
    await second.turn(true);
    const taken = (await second.reaches("port_taken", "ready")).state;
    await second.turn(false);
    await second.stop();
    const kept = [(await first.show()).state, await first.list(access), await tailscale.mappings()];
    await first.turn(false);
    const third = await switchedAt({ tailscale });
    await third.ready();
    await first.turn(true);
    expect({ taken, kept, back: (await first.reaches("port_taken", "ready")).state, third: (await third.show()).state }).toEqual({ taken: "port_taken", kept: ["ready", 200, mappings], back: "port_taken", third: "ready" });
  });
});
