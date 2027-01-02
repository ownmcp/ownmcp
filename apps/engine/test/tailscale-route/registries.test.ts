import { afterEach, describe, expect, test } from "bun:test";
import { Wanted, writeOnItsOwn } from "@ownmcp.dev/actions/registry";
import { errorMeta } from "@ownmcp.dev/contracts/errors";
import { calling, cameBefore, hinted } from "@ownmcp.dev/core/call-order";
import { maxOpenRequests } from "@ownmcp.dev/front/server";
import { Deferred, Effect, Exit, Schema } from "effect";
import { maxOpenListens } from "../../src/tailscale-route/registries.ts";
import { heldClock } from "../connect-engine.ts";
import { call, change, closeRoutes, listed, listen, type Name, openRoute, raw, type Route, rpc, silentListen, tokenOf, toolOf, until } from "./harness.ts";
import { moving } from "./issuer.ts";

afterEach(closeRoutes);

const gate = () => {
  const passed = Deferred.makeUnsafe<void>();
  return { wait: Deferred.await(passed), open: () => void Deferred.doneUnsafe(passed, Exit.void) };
};

const held = (route: Route, name: Name = "A", tool = "held") => raw(route, "tools/call", { name: tool, arguments: {} }, { token: tokenOf(name) });

const everyPlace = async (route: Route, last = "held") => {
  const clients = await Promise.all(Array.from({ length: maxOpenRequests }, (_, index) => held(route, "A", index === 0 ? last : "held")));
  await route.sides.A.started(maxOpenRequests);
  return clients;
};

const settled = () => Bun.sleep(100);

describe("two registrations on one listener", () => {
  test("list and call their own tools alone, and one tool name has its own fields for each", async () => {
    const account = Schema.Struct({ account: Schema.String });
    const route = await openRoute({ tools: { A: [toolOf("shared", account), toolOf("own")], B: [toolOf("shared")] } });
    const shown = async (name: Name) => (await listed(route, name)).map((tool) => `${tool.name}(${Object.keys(tool.inputSchema.properties ?? {}).join()})`).sort();
    expect({ A: await shown("A"), B: await shown("B") }).toEqual({ A: ["own()", "shared(account)"], B: ["shared()"] });
    const foreign = await rpc(call(route, "own", { token: tokenOf("B") }));
    const absent = await rpc(call(route, "absent", { token: tokenOf("B") }));
    expect({ status: foreign.status, error: JSON.stringify(foreign.body.error).replace("own", "absent"), calls: [route.sides.A.calls, route.sides.B.calls] }).toEqual({ status: absent.status, error: JSON.stringify(absent.body.error), calls: [[], []] });
    expect(foreign.body.error.code).toBe(-32602);
  });

  test("hear the list changes of their own tools alone, each change in each listen", async () => {
    const route = await openRoute();
    const [first, second, other] = [await listen(route), await listen(route), await listen(route, "B")];
    await change(route, "A", "one");
    await Promise.all([first.heard(1), second.heard(1)]);
    await change(route, "A", "two");
    await Promise.all([first.heard(2), second.heard(2)]);
    await settled();
    expect([first, second, other].map(({ changes }) => changes())).toEqual([2, 2, 0]);
  });
});

describe("the registry of a registration", () => {
  test("is built once by two first requests that arrive together", async () => {
    const building = gate();
    const route = await openRoute({ built: () => building.wait });
    const both = [rpc(call(route, "quick")), rpc(call(route, "quick"))];
    await until(() => route.sides.A.builds > 0);
    await settled();
    building.open();
    expect({ statuses: (await Promise.all(both)).map(({ status }) => status), builds: route.sides.A.builds, held: route.registryCount("A") }).toEqual({ statuses: [200, 200], builds: 1, held: 1 });
  });

  test("serves every request and listen of it, and its build sees no request", async () => {
    const route = await openRoute();
    for (let count = 0; count < 3; count++) await rpc(call(route, "quick"));
    await listen(route);
    await listen(route);
    expect({ builds: route.sides.A.builds, withRequest: route.sides.A.withRequest }).toEqual({ builds: 1, withRequest: 0 });
  });

  test("is built again by the next request after a build that died", async () => {
    let broken = true;
    const route = await openRoute({ built: () => Effect.suspend(() => (broken ? Effect.die(new TypeError("secret-text")) : Effect.void)) });
    const first = await rpc(call(route, "quick"));
    broken = false;
    expect({ statuses: [first.status, (await rpc(call(route, "quick"))).status], logs: route.logs, held: route.registryCount("A") }).toEqual({ statuses: [500, 200], logs: [expect.stringContaining("TypeError")], held: 1 });
    expect(route.logs.join()).not.toContain("secret-");
  });
});

describe("the end of a registration", () => {
  test("ends its listen without an error, answers its running call with the cut, waits for no client that reads nothing, and leaves the other registration alone", async () => {
    const route = await openRoute();
    const listening = await listen(route);
    const running = await held(route);
    await silentListen(route);
    const other = { listening: await listen(route, "B"), running: await held(route, "B") };
    await Promise.all([route.sides.A.started(1), route.sides.B.started(1)]);
    const from = performance.now();
    const ending = route.end("A", { grace: 500, refusals: 500 });
    await listening.ended();
    const listenFirst = performance.now() - from < 500 && !running.state.text.includes(errorMeta);
    await ending;
    const took = performance.now() - from;
    await running.until(({ text }) => text.includes(errorMeta));
    expect({ listenFirst, inTime: took < 2500, waited: took >= 500, held: route.registryCount("A"), listening: listening.state.text.includes("error"), running: running.state.text.includes("grant_denied") }).toEqual({ listenFirst: true, inTime: true, waited: true, held: 0, listening: false, running: true });
    await change(route, "B", "added");
    await other.listening.heard(1);
    route.sides.B.release("held");
    await other.running.until(({ text }) => text.includes('"structuredContent":{"tool":"held"}'));
    expect(other.listening.isEnded()).toBe(false);
  });

  test("lets a call that ends within the grace give its own answer", async () => {
    const { clock, later } = moving(4000);
    const route = await openRoute({ clock });
    const running = await held(route);
    await route.sides.A.started(1);
    const ending = route.end("A", { grace: 4000 });
    await settled();
    later(3999);
    await settled();
    route.sides.A.release("held");
    await ending;
    await running.until(({ text }) => text.includes('"structuredContent":{"tool":"held"}'));
  });

  test("answers 401 to a request that arrived before, during or after the build, and leaves no registry", async () => {
    const statuses: Record<string, number> = {};
    const verifying = gate();
    const early = await openRoute({ verified: verifying.wait });
    const before = await held(early, "A", "quick");
    await until(() => early.verifications() === 1);
    await early.end("A");
    verifying.open();
    statuses["before"] = await before.status();

    const during = await openRoute({ built: () => Effect.never });
    const building = await held(during, "A", "quick");
    await until(() => during.sides.A.builds === 1);
    await during.end("A");
    statuses["during"] = await building.status();

    const built = await openRoute();
    await rpc(call(built, "quick"));
    const after = await raw(built, "tools/call", { name: "quick", arguments: {} }, {}, 1);
    await settled();
    await built.end("A");
    statuses["after"] = await after.status();
    after.finish();

    expect({ statuses, builds: early.sides.A.builds, held: [early, during, built].map((route) => route.registryCount("A")), calls: built.sides.A.calls }).toEqual({ statuses: { before: 401, during: 401, after: 401 }, builds: 0, held: [0, 0, 0], calls: ["quick"] });
  });

  test("answers 401 at once to a request that waits for a place, and runs no tool for it", async () => {
    const route = await openRoute();
    await everyPlace(route);
    const waiting = await held(route, "A", "quick");
    await settled();
    const ending = route.end("A", { grace: 1500 });
    const from = performance.now();
    const status = await waiting.status();
    const took = performance.now() - from;
    await ending;
    expect({ status, atOnce: took < 1000, quick: route.sides.A.calls.includes("quick"), held: route.registryCount("A") }).toEqual({ status: 401, atOnce: true, quick: false, held: 0 });
  });

  test("answers 503 to a waiting request whose bearer is still current, and the next request builds a new registry", async () => {
    const route = await openRoute();
    await rpc(call(route, "quick"));
    const waiting = await raw(route, "tools/call", { name: "quick", arguments: {} }, {}, 1);
    await settled();
    await route.end("A", { current: true });
    expect({ waiting: await waiting.status(), next: (await rpc(call(route, "quick"))).status, builds: route.sides.A.builds }).toEqual({ waiting: 503, next: 200, builds: 2 });
  });

  test("is waited for by a second end of the same registration", async () => {
    const route = await openRoute();
    await held(route);
    await route.sides.A.started(1);
    const ended: string[] = [];
    const first = route.end("A", { grace: 300 }).then(() => void ended.push("first"));
    await Promise.all([first, route.end("A", { grace: 0 }).then(() => void ended.push(`second with ${route.registryCount("A")} held`))]);
    expect(ended).toEqual(["first", "second with 0 held"]);
  });
});

test("the stop of the listener answers 503 to a request that comes through its check afterwards, and builds no registry for it", async () => {
  const verifying = gate();
  const route = await openRoute({ verified: verifying.wait });
  const late = await held(route, "A", "quick");
  await until(() => route.verifications() === 1);
  const stopping = route.stop();
  verifying.open();
  expect({ status: await late.status(), builds: route.sides.A.builds }).toEqual({ status: 503, builds: 0 });
  await stopping;
});

test.each(["tools/call", "subscriptions/listen"])("a %s whose bearer stops being current before the last byte of its body gets 401 and runs nothing", async (method) => {
  const route = await openRoute();
  await listed(route, "A");
  const late = await raw(route, method, method === "tools/call" ? { name: "quick", arguments: {} } : { notifications: { toolsListChanged: true } }, {}, 1);
  await settled();
  route.stale.add("A");
  late.finish();
  expect({ status: await late.status(), calls: route.sides.A.calls }).toEqual({ status: 401, calls: [] });
});

test("a call whose body is still on its way counts as made before the answer another call gets meanwhile", async () => {
  const seen: Array<boolean> = [];
  const reads = (tool: string) =>
    calling((call) => Effect.sync(() => {
      if (tool === "quick") hinted(call, "body", "scope");
      else seen.push(cameBefore(call, "body", "scope"));
      return tool;
    }));
  const route = await openRoute({ reads });
  const waiting = await raw(route, "tools/call", { name: "held", arguments: {} }, { token: tokenOf("A") }, 1);
  await settled();
  await rpc(call(route, "quick"));
  waiting.finish();
  const status = await waiting.status();
  await rpc(call(route, "held"));
  expect({ status, seen }).toEqual({ status: 200, seen: [true, false] });
});

test("bodies that never end get 408 after their deadline and free every place", async () => {
  const route = await openRoute({ bodyWithin: 300 });
  const endless = await Promise.all(Array.from({ length: maxOpenRequests }, () => raw(route, "tools/call", { name: "quick", arguments: {} }, {}, 1)));
  const statuses = await Promise.all(endless.map(({ status }) => status()));
  expect({ statuses: [...new Set(statuses)], next: (await rpc(call(route, "quick"))).status }).toEqual({ statuses: [408], next: 200 });
});

describe("the open listens of a registration", () => {
  test("end by themselves: a running call goes on, and a new listen hears the next change", async () => {
    const route = await openRoute();
    const open = [await listen(route), await listen(route)];
    const running = await held(route);
    await route.sides.A.started(1);
    await route.endListens("A");
    await Promise.all(open.map(({ ended }) => ended()));
    const next = await listen(route);
    await change(route, "A", "added");
    await next.heard(1);
    route.sides.A.release("held");
    await running.until(({ text }) => text.includes('"structuredContent":{"tool":"held"}'));
    expect({ next: next.isEnded(), errors: open.filter(({ state }) => state.text.includes("error")).length, builds: route.sides.A.builds }).toEqual({ next: false, errors: 0, builds: 1 });
  });

  test("hold up no later end of the registration once they ended, also when a client reads nothing", async () => {
    const route = await openRoute();
    await silentListen(route);
    await route.endListens("A");
    await Bun.sleep(700);
    const from = performance.now();
    await route.end("A", { grace: 0, refusals: 2000 });
    expect({ atOnce: performance.now() - from < 1000, held: route.registryCount("A") }).toEqual({ atOnce: true, held: 0 });
  });

  test(`are at most ${maxOpenListens}: one more ends the oldest and hears the next change`, async () => {
    const route = await openRoute();
    const [first, second] = [await listen(route), await listen(route)];
    for (let count = 2; count < maxOpenListens; count++) await listen(route);
    const before = first.isEnded();
    const last = await listen(route);
    await first.ended();
    await change(route, "A", "added");
    await last.heard(1);
    expect({ before, second: second.isEnded(), last: last.isEnded() }).toEqual({ before: false, second: false, last: false });
  });
});

test(`request ${maxOpenRequests + 1} of a registration waits until one of the open ones has its answer, while a listen and the other registration pass`, async () => {
  const route = await openRoute();
  const [first] = await everyPlace(route, "held_apart");
  const waiting = await held(route, "A", "quick");
  await listen(route);
  const other = await rpc(call(route, "quick", { token: tokenOf("B") }));
  await settled();
  const before = route.sides.A.calls.includes("quick");
  route.sides.A.release("held_apart");
  await first?.until(({ text }) => text.includes('"structuredContent":{"tool":"held_apart"}'));
  expect({ other: other.status, before, status: await waiting.status() }).toEqual({ other: 200, before: false, status: 200 });
});

test("a client that goes away during its call frees its place", async () => {
  const route = await openRoute();
  const [first] = await everyPlace(route);
  const waiting = await held(route, "A", "quick");
  await settled();
  const before = route.sides.A.calls.includes("quick");
  first?.socket.destroy();
  expect({ before, status: await waiting.status() }).toEqual({ before: false, status: 200 });
});

test.each<readonly [string, object]>([
  ["one answer", {}],
  ["reports of its progress", { progressToken: 1 }],
])("a client that goes away during a write with %s no longer wants it", async (_, _meta) => {
  const answers = gate();
  const told = Promise.withResolvers<boolean>();
  const write = writeOnItsOwn(Effect.andThen(answers.wait, Effect.as(Effect.tap(Effect.flatten(Wanted), (isWanted) => Effect.sync(() => told.resolve(isWanted))), "")));
  const route = await openRoute({ reads: () => write });
  const client = await raw(route, "tools/call", { name: "held", arguments: {}, _meta }, { token: tokenOf("A") });
  await route.sides.A.started(1);
  client.socket.destroy();
  await settled();
  answers.open();
  expect(await told.promise).toBe(false);
});

describe("a call that tells its client every 15 seconds that it runs", () => {
  const progress = "notifications/progress";
  const told = (text: string) => text.split(progress).length - 1;
  const watched = (route: Route, name: Name = "A") => raw(route, "tools/call", { name: "held", arguments: {}, _meta: { progressToken: 1 } }, { token: tokenOf(name) });

  test("tells it to its own registration alone, although the other one chose the same id and token", async () => {
    const { clock, due, pass } = heldClock();
    const route = await openRoute({ clock });
    const first = await watched(route);
    await route.sides.A.started(1);
    await until(() => due(15) === 1);
    await pass(16);
    await first.until(({ text }) => told(text) === 1);
    const second = await watched(route, "B");
    await route.sides.B.started(1);
    await until(() => due(15) === 2);
    await pass(16);
    await Promise.all([first.until(({ text }) => told(text) >= 2), second.until(({ text }) => told(text) >= 1)]);
    for (const { release } of Object.values(route.sides)) release("held");
    await Promise.all([first, second].map(({ until: seen }) => seen(({ text }) => text.endsWith("0\r\n\r\n"))));
    expect([first, second].map(({ state: { text } }) => told(text))).toEqual([2, 1]);
  });

  test("frees its place when the client goes away", async () => {
    const { clock, due, pass } = heldClock();
    const route = await openRoute({ clock });
    const leaving = await watched(route);
    await until(() => due(15) === 1);
    await Promise.all(Array.from({ length: maxOpenRequests - 1 }, () => held(route)));
    await route.sides.A.started(maxOpenRequests);
    await pass(16);
    await leaving.until(({ text }) => text.includes(progress));
    const waiting = await held(route, "A", "quick");
    await settled();
    const before = route.sides.A.calls.includes("quick");
    leaving.socket.destroy();
    expect({ before, status: await waiting.status() }).toEqual({ before: false, status: 200 });
  });
});
