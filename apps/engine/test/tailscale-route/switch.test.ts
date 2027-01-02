import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import type { Face } from "@ownmcp.dev/contracts/device-activity";
import type { RouteState } from "@ownmcp.dev/contracts/tailscale";
import { Effect, Option } from "effect";
import { productHost } from "../../src/tailscale-route/serve/host.ts";
import { listenersOf, scratch } from "../harness.ts";
import { gate } from "../registered-accounts.ts";
import { dialled, host, until } from "./harness.ts";
import { owner } from "./sign-in.ts";
import { closeSwitched, savedAt, type Switched, switchedAt } from "./switched.ts";
import { forwarding, isAlive, listenersLeft, mappingsLeft, nextOf, standInTailscale } from "./tailscale.ts";

afterEach(closeSwitched);

const instancePath = "/.well-known/ownmcp/instance";

const addresses = ["/mcp", "/.well-known/oauth-protected-resource/mcp", "/.well-known/oauth-authorization-server", instancePath, "/oauth/register", "/oauth/authorize", "/oauth/token", "/oauth/revoke"];

type Live = Awaited<ReturnType<Switched["live"]>>;

const direct = async ({ own, prefix }: Pick<Live, "own" | "prefix">, address: string, init: RequestInit = {}) => {
  const response = await fetch(`http://127.0.0.1:${own}/${prefix}${address}`, { keepalive: false, redirect: "manual", ...init, headers: { host, ...Object.fromEntries(new Headers(init.headers)) } });
  return { status: response.status, text: await response.text(), headers: response.headers };
};

const statusOf = async (live: Pick<Live, "own" | "prefix">, address: string) => (await direct(live, address)).status;

const lineOf = async (port: number, target: string) => {
  const client = await dialled({ port });
  client.socket.write(`GET ${target} HTTP/1.1\r\nhost: ${host}\r\nconnection: close\r\n\r\n`);
  await client.until(({ closed }) => closed);
  return client.status();
};

describe("the switch of the private network route", () => {
  test("opens one loopback port behind a new random prefix with each turn, through one tailscale serve in the foreground", async () => {
    const engine = await switchedAt();
    const first = await engine.ready();
    const firstListeners = await listenersOf(process.pid);
    const instance = (await direct(first, instancePath)).text;
    await engine.turn(false);
    const second = await engine.ready();
    const target = /^http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{32}$/;
    expect({
      shown: first.shown,
      served: engine.tailscale.calls("serve").map(({ args }) => args),
      listeners: [firstListeners.length, firstListeners.every((line) => line.includes(`127.0.0.1:${first.own}`))],
      oldPrefix: await statusOf({ own: second.own, prefix: first.prefix }, "/.well-known/oauth-authorization-server"),
      newPrefix: await statusOf(second, "/.well-known/oauth-authorization-server"),
      sameInstance: (await direct(second, instancePath)).text === instance,
    }).toEqual({
      shown: { on: true, warning: expect.stringMatching(/^While this is on, anyone with a user account on this \w+ can also reach your connected accounts\.$/), state: "ready", address: `https://${host}/mcp`, observation: expect.objectContaining({ task: "tailscale route", phase: "ready", outcome: "ready" }), captive: "unknown" },
      served: [first.target, second.target].map(() => ["serve", "--https=443", expect.stringMatching(target)]),
      listeners: [1, true],
      oldPrefix: 404,
      newPrefix: 200,
      sameInstance: false,
    });
  });

  test("while it is off, after a restart too, no port listens, no tailscale runs, and the last observation stays", async () => {
    const root = scratch("switch-off");
    const tailscale = standInTailscale();
    const engine = await switchedAt({ root, tailscale });
    await engine.ready();
    const off = await engine.turn(false);
    const calls = tailscale.calls().length;
    await engine.stop();
    const next = await switchedAt({ root, tailscale });
    const shown = [await next.show(), await next.show()];
    expect({ off, shown, listeners: await listenersLeft(), calls: tailscale.calls().length }).toEqual({
      off: { on: false, state: "off", observation: expect.objectContaining({ phase: "withdrawal", outcome: "withdrawn" }), captive: "unknown" },
      shown: [off, off],
      listeners: [],
      calls,
    });
  });

  test("a saved switch that is on opens the route again after a restart, and the assistant keeps its sign-in", async () => {
    const root = scratch("switch-on");
    const tailscale = standInTailscale();
    const engine = await switchedAt({ root, tailscale });
    await engine.ready();
    const { id, access, refresh } = await engine.signedIn();
    await engine.turn(false);
    await engine.ready();
    const again = await engine.list(access);
    await engine.stop();
    const next = await switchedAt({ root, tailscale, time: engine.time });
    await next.reaches("ready");
    await next.live();
    expect({ again, access: await next.list(access), refreshed: (await next.refresh(id, refresh)).status }).toEqual({ again: 200, access: 200, refreshed: 200 });
  });

  test.each([
    ["on a system without a measurement, as this version treats every system", { host: { isMeasured: productHost.isMeasured } }, "unmeasured"],
    ["in an engine without the desktop app", { hasApp: false }, "needs_app"],
  ] as const)("refuses the switch-on %s, saves nothing, and says why", async (_, options, state) => {
    const engine = await switchedAt(options);
    const refused = await engine.turn(true).then(
      () => "switched",
      (error: unknown) => error,
    );
    const attempts = (await engine.attempts()).map(({ action, outcome }) => [action, outcome]);
    const off = await engine.turn(false);
    const shown = { on: false, state, next: String(nextOf(state)), captive: "unchecked" as const };
    expect({ refused, attempts, off, shown: await engine.show(), calls: engine.tailscale.calls(), listeners: await listenersLeft() }).toEqual({
      refused: expect.objectContaining({ _tag: "InputInvalid", paths: ["/on"], details: [{ origin: "core", text: expect.stringContaining(String(nextOf(state))) }] }),
      attempts: [["tailscale route", { kind: "failed", error: "InputInvalid" }]],
      off: shown,
      shown,
      calls: [],
      listeners: [],
    });
  });

  test("a refused switch-on leaves no file, and a switch saved as on stays shut on a system without a measurement", async () => {
    const root = scratch("switch-unmeasured");
    const engine = await switchedAt({ root, host: { isMeasured: false } });
    await engine.turn(true).catch(() => undefined);
    const isSaved = existsSync(savedAt(root));
    await engine.stop();
    const measured = await switchedAt({ root });
    await measured.ready();
    await measured.stop();
    const later = await switchedAt({ root, host: { isMeasured: false } });
    const shown = await later.show();
    expect({ isSaved, on: shown.on, open: shown.state === "ready" || shown.state === "starting", calls: later.tailscale.calls(), listeners: await listenersLeft() }).toEqual({ isSaved: false, on: true, open: false, calls: [], listeners: [] });
  });

  test("answers the instance address alone until the address answers with this instance, to anyone and uncached", async () => {
    const seen = gate();
    let isHeld = true;
    const tailscale = standInTailscale();
    const engine = await switchedAt({ tailscale, host: { instanceAt: () => (isHeld ? Effect.as(seen.wait, Option.none()) : Effect.promise(async () => Option.some(JSON.parse((await direct(await engine.live(), instancePath)).text).instance))) } });
    const starting = await engine.turn(true);
    await seen.reached;
    const live = await engine.live();
    const before = await Promise.all(addresses.map(async (address) => [address, await statusOf(live, address)]));
    const { headers, text } = await direct(live, instancePath);
    isHeld = false;
    seen.open();
    const shown = await engine.reaches("ready");
    const documents = addresses.slice(1, 4);
    const after = await Promise.all(documents.map((address) => statusOf(live, address)));
    let asked = 0;
    while (asked < 200 && (await statusOf(live, documents[asked % 3] ?? "")) === 200) asked += 1;
    expect({ starting, before, cache: headers.get("cache-control"), instance: JSON.parse(text), address: shown.address, after, isLimited: asked > 100 && asked < 121 }).toEqual({
      starting: expect.objectContaining({ on: true, state: "starting", next: nextOf("starting") }),
      before: addresses.map((address) => [address, address === instancePath ? 200 : 503]),
      cache: "no-store",
      instance: { instance: expect.stringMatching(/^[0-9a-f]{32}$/) },
      address: `https://${host}/mcp`,
      after: [200, 200, 200],
      isLimited: true,
    });
  });

  test("refuses each request that came through Funnel with an empty 403 on every address, and counts none of them", async () => {
    const engine = await switchedAt();
    const live = await engine.ready();
    const { access } = await engine.signedIn();
    const headers = { "tailscale-user-login": owner.login, authorization: `Bearer ${access}` };
    const refused = [];
    for (const address of addresses) for (const value of ["?1", "?0", ""]) for (const method of ["GET", "POST"]) refused.push([address, value, method, await direct(live, address, { method, headers: { ...headers, "tailscale-funnel-request": value } })] as const);
    for (let sent = 0; sent < 130; sent++) await direct(live, instancePath, { headers: { "tailscale-funnel-request": "?1" } });
    expect({
      open: refused.filter(([, , , { status, text }]) => status !== 403 || text !== "").map(([address, value, method]) => [address, value, method]),
      after: await Promise.all([statusOf(live, instancePath), engine.list(access)]),
    }).toEqual({ open: [], after: [200, 200] });
  });

  test("answers 404 to a path that climbs out of the prefix", async () => {
    const engine = await switchedAt();
    const { own, prefix } = await engine.ready();
    const paths = [`/${prefix}/../x`, `/${prefix}/%2e%2e/x`, `/${prefix}/../oauth/authorize`, `/${prefix}/%2e%2e${instancePath}`];
    const answers = [];
    for (const each of paths) answers.push(await lineOf(own, each));
    expect({ answers, inside: await lineOf(own, `/${prefix}${instancePath}`) }).toEqual({ answers: paths.map(() => 404), inside: 200 });
  });

  test("ends in the state of the last of two switches at once, with one tailscale serve at most", async () => {
    const tailscale = standInTailscale();
    const engine = await switchedAt({ tailscale });
    await engine.ready();
    const alive = () => tailscale.calls("serve").filter(({ pid }) => isAlive(pid)).length;
    tailscale.set({ hangs: ["mappings"] });
    const reads = tailscale.calls("mappings").length;
    const off = engine.turn(false);
    await until(() => tailscale.calls("mappings").length > reads && alive() === 0, 20_000).catch(() => undefined);
    const during = alive();
    const on = engine.turn(true);
    for (const from = performance.now(); !(await engine.show()).on && performance.now() - from < 10_000; ) await Bun.sleep(5);
    tailscale.set({ hangs: [] });
    await Promise.all([off, on]);
    const afterOn = [(await engine.reaches("ready", "port_taken", "off")).state, alive(), tailscale.calls("serve").length];
    await engine.turn(false);
    tailscale.set({ hangs: ["serve"] });
    const before = tailscale.calls("serve").length;
    const starting = engine.turn(true);
    await until(() => tailscale.calls("serve").length > before, 20_000);
    const last = engine.turn(false);
    await Promise.all([starting, last]);
    expect({ during, afterOn, afterOff: [(await engine.reaches("off")).on, alive(), tailscale.calls("serve").length], mappings: await mappingsLeft(tailscale) }).toEqual({ during: 0, afterOn: ["ready", 1, 2], afterOff: [false, 0, 3], mappings: {} });
  });

  test("gives the command that a state asks for beside its next step, and takes it away with the state", async () => {
    const engine = await switchedAt();
    const told = async (state: RouteState) => {
      const { next, command } = await engine.reaches(state);
      return [next, command];
    };
    engine.tailscale.set({ denies: true });
    await engine.turn(true);
    const denied = await told("no_permission");
    engine.tailscale.set({ denies: false });
    engine.tailscale.background(forwarding("http://127.0.0.1:3000"));
    await engine.turn(true);
    const taken = await told("port_taken");
    engine.tailscale.background({});
    expect({ denied, taken, ready: await told("ready") }).toEqual({ denied: [nextOf("no_permission"), "sudo tailscale set --operator=$USER"], taken: [nextOf("port_taken"), "tailscale serve status"], ready: [undefined, undefined] });
  });

  test("leaves one entry in the activity of this device for each turn, with who asked for it and the state that it answered", async () => {
    const engine = await switchedAt();
    const answers = [await engine.turn(true, "interface"), await engine.turn(false, "command")];
    const attempts = (await engine.attempts()).map(({ by, action, target, outcome, ...more }) => ({ by, action, target, outcome, wanted: "wanted" in more && more.wanted }));
    const turned = (face: Face, wanted: boolean, state: RouteState | undefined) => ({ by: { kind: "owner", face }, action: "tailscale route", target: "private_network", outcome: { kind: "returned", state }, wanted }) as (typeof attempts)[number];
    expect(attempts).toEqual([turned("command", false, answers[1]?.state), turned("interface", true, answers[0]?.state)]);
  });

  test("names no login, prefix, target, code or token in any answer, log line or saved file, and none of the words of tailscale", async () => {
    const root = scratch("switch-secrets");
    const tailscale = standInTailscale();
    const engine = await switchedAt({ root, tailscale });
    const answers = [];
    for (const fails of [["status"], ["mappings"], ["serve"]] as const) {
      tailscale.set({ fails });
      await engine.turn(true);
      answers.push(await engine.reaches("connection_unavailable"));
      await engine.turn(false);
    }
    tailscale.set({ fails: [], denies: true });
    await engine.turn(true);
    answers.push(await engine.reaches("no_permission"));
    tailscale.set({ denies: false });
    tailscale.background(forwarding("http://127.0.0.1:3000/secret-other"));
    await engine.turn(true);
    answers.push(await engine.reaches("port_taken"));
    tailscale.background({});
    const { shown, prefix, own } = await engine.ready();
    const { access, refresh } = await engine.signedIn();
    answers.push(shown);
    const saved = [readFileSync(savedAt(root), "utf8")];
    answers.push(await engine.turn(false));
    saved.push(readFileSync(savedAt(root), "utf8"));
    const secrets = [owner.login, owner.device, owner.node, prefix, access, refresh, "127.0.0.1", "secret-words", "secret-other", "sudo tailscale serve"];
    const told = { answers: JSON.stringify(answers), logs: engine.logs.join("\n"), saved: saved.join("\n") };
    expect({
      found: Object.entries(told).flatMap(([where, text]) => secrets.filter((secret) => text.includes(secret)).map((secret) => [where, secret])),
      hosts: [told.logs, told.saved].filter((text) => text.includes("secret-")),
      port: [told.answers, told.logs].filter((text) => text.includes(String(own))),
      hasLogs: engine.logs.includes("The private network route: ready"),
    }).toEqual({ found: [], hosts: [], port: [], hasLogs: true });
  });
});
