import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { type Clock, Duration, Effect, Layer, Logger, ManagedRuntime, PubSub, Result, Schema } from "effect";
import { FixtureSite, fixedPorts, layerWith } from "../../../../fixtures/site/site.ts";
import type { AccountId } from "../../../../fixtures/site/state.ts";
import { NoAnswer, Refused } from "../../../../packages/browser/errors.ts";
import { holdersOf, processTable } from "../../../../packages/browser/processes.ts";
import { accountLayout } from "../../../../packages/browser/profile.ts";
import type { Generation } from "../../../../packages/browser/supervisor.ts";
import { onScreen } from "../../../../packages/browser/test/on-screen.ts";
import type { Instrument } from "../../src/lease.ts";
import { chromeBrowser, type ConnectEngine, connectEngineAt, type ConnectOptions, decodeState } from "../connect-engine.ts";
import { siteRecipeWith } from "../edited-recipe.ts";
import { removeOnceReleased } from "../../../../packages/browser/test/removal.ts";
import { withEnvironment } from "../../../../packages/browser/test/support.ts";
import { scratch } from "../harness.ts";
import { actionOver, callAction, integration, pagesIn, passing, testEndpoint, watching } from "../platform-engine.ts";
import { answerOf, assistantAt, closeAll, gate, until } from "../registered-accounts.ts";
import { foldersIn, inFenceFile, keysIn, storesIn } from "../saved-accounts.ts";
import { behindFront, type Front, heldOnce, pausedCalls, withheldOnce } from "./harness.ts";
import { closeByPerson, evaluateIn, settles, signedInAs } from "./person.ts";
import { windowRecord } from "./window-record.ts";

const closers: Array<() => Promise<unknown>> = [];

afterEach(async () => {
  await closeAll();
  for (const close of closers.splice(0).reverse()) await close();
});

const siteRunning = async () => {
  const runtime = ManagedRuntime.make(Layer.merge(layerWith({ ports: fixedPorts }), Logger.layer([])));
  closers.push(() => runtime.dispose());
  return runtime.runPromise(FixtureSite);
};

type Beside = { readonly root?: string | undefined; readonly intercept?: Parameters<typeof watching>[0]; readonly around?: Instrument; readonly clock?: Clock.Clock };

const accountIn = (end: Awaited<ReturnType<ConnectEngine["ends"]>>) => {
  if (!("account" in end) || end.account === undefined) throw new Error(`The account did not connect: ${JSON.stringify(end)}.`);
  return end.account;
};

const plain: Instrument = (_, chrome) => Effect.succeed(chrome);

const worldAt = async (label: string, origin: string, recipes?: ConnectOptions["recipes"], { root = scratch(`connect-chrome-${label}`), intercept, around = plain, clock }: Beside = {}) => {
  const watch = watching(intercept);
  const engine = await connectEngineAt(root, chromeBrowser(root, (account, chrome) => Effect.flatMap(around(account, chrome), (held) => watch.instrument(account, held))), { chromes: "installed", ...(clock === undefined ? {} : { clock }), ...(recipes === undefined ? {} : { recipes }) });
  closers.push(engine.stop);
  const windowOf = async (attempt: string) => {
    const reply = await engine.waits(attempt);
    const generation = watch.watched().at(-1);
    const page = generation?.made.at(-1);
    if (!("state" in reply) || reply.state !== "waiting" || generation === undefined || page === undefined) throw new Error(`No sign-in window opened: ${JSON.stringify(reply)}.`);
    const at = { generation, page };
    await settles(async () => (await evaluateIn(at, "location.origin")) === origin, "The page of the sign-in window");
    return at;
  };
  const closes = async (attempt: string, at: Awaited<ReturnType<typeof windowOf>>) => {
    let ended = false;
    const ending = engine.ends(attempt).finally(() => {
      ended = true;
    });
    for (let press = 0; press < 6 && !ended && (await engine.list()).attempts?.[0]?.state === "waiting"; press++) {
      await closeByPerson(at.generation, at.page);
      await Bun.sleep(1_000);
    }
    return ending;
  };
  const signsIn = async (attempt: string, person: AccountId) => {
    const at = await windowOf(attempt);
    const before = await evaluateIn(at, `fetch("/session").then(({ status }) => status)`);
    await evaluateIn(at, signedInAs(person));
    return { before, end: await closes(attempt, at) };
  };
  const call = (tool: string, account: string, input = {}, intentId?: string) => answerOf(actionOver(engine.target, "tool call", { tool, account, input, ...(intentId === undefined ? {} : { intentId }) }));
  const added = async () => {
    const { before, end } = await signsIn(await engine.start({ integration }), "a");
    return { before, account: accountIn(end) };
  };
  return { root, watch, engine, windowOf, closes, signsIn, call, added };
};

const worldOf = async (label: string, recipes?: ConnectOptions["recipes"]) => {
  const site = await siteRunning();
  return { ...(await worldAt(label, site.origin, recipes)), site };
};

type World = Awaited<ReturnType<typeof worldAt>>;

const signedOutIn = async ({ watch, call }: World, account: string) => {
  await call("whoami", account);
  const generation = watch.watched().at(-1);
  const page = generation?.made[0];
  if (generation === undefined || page === undefined) throw new Error("No Chrome reads for the account.");
  await evaluateIn({ generation, page }, `fetch("/session", { method: "DELETE" }).then(({ status }) => status)`);
};

const killedIn = ({ watch }: World) => {
  for (const { pid, stopped } of watch.watched()) if (!stopped) process.kill(pid, "SIGKILL");
};

type Rule = Parameters<Front["during"]>[0];

const asksSession: Rule["matches"] = (method, url) => method === "GET" && url.pathname === "/session";

const sentTo = (location: string, reached = async () => {}): Rule => ({
  matches: asksSession,
  answer: async () => {
    await reached();
    return new Response(null, { status: 302, headers: { location } });
  },
});

const atCheck = (reached?: () => Promise<void>) => sentTo("/checkpoint/challenge", reached);

const checkedRecipes = new Map([[integration, siteRecipeWith({ "auth.checkpoint": [{ location: "/checkpoint/challenge" }], "auth.signedOut": [{ location: "/login" }] })]]);

const versionHeld = (nth: number, side: "before" | "after") => {
  const held = gate();
  let [armed, asked] = [false, 0];
  const intercept: NonNullable<Beside["intercept"]> = (_, chrome) => (method, params, sessionId, within) =>
    Effect.suspend(() => {
      const reply = chrome.call(method, params, sessionId, within);
      if (!armed || method !== "Browser.getVersion") return reply;
      asked += 1;
      if (asked !== nth) return reply;
      return side === "before" ? Effect.andThen(held.wait, reply) : Effect.tap(reply, () => held.wait);
    });
  return { intercept, reached: held.reached, open: held.open, arm: () => void (armed = true) };
};

const allStopped = ({ watched }: ReturnType<typeof watching>) => watched().every(({ stopped }) => stopped);

const frontOrigin = `http://127.0.0.1:${fixedPorts.origin}`;

const stateOf = (reply: Awaited<ReturnType<ConnectEngine["send"]>>) => ("state" in reply ? reply.state : reply.error);

const holdersIn = async (root: string, folder: string) => holdersOf(process.platform, await Effect.runPromise(processTable()), accountLayout(root, folder).profile).holders.length;

const leftIn = (root: string) => ({ folders: foldersIn(root), stores: storesIn(root), keys: keysIn(root), rows: ["candidate", "removal"].map((table) => inFenceFile(root, `SELECT count(*) FROM ${table}`)[0]?.[0]) });

const nothing = { folders: [], stores: [], keys: [], rows: [0, 0] };

const settledIn = async (root: string) => {
  await until(async () => JSON.stringify(leftIn(root)) === JSON.stringify(nothing));
  return leftIn(root);
};

describe("account connect with Chrome", () => {
  test("adds the person who signed in in the window, and the first call answers in the same engine run", async () => {
    const { root, added, call, engine } = await worldOf("add");
    const { before, account } = await added();
    expect({ before, answer: await call("whoami", account), listed: (await engine.list()).accounts.map(({ selector, state }) => [selector, state]), folders: foldersIn(root) }).toEqual({ before: 401, answer: { result: { id: "a" }, observation: expect.anything() }, listed: [[account, "active"]], folders: [account] });
  }, 120_000);

  test("never reads with the Chrome of the sign-in window, after an account was added and after it was repaired", async () => {
    const world = await worldOf("own-chrome");
    const { call, closes, engine, watch, windowOf } = world;
    const readsAfter = async (request: Parameters<typeof engine.start>[0]) => {
      const attempt = await engine.start(request);
      const at = await windowOf(attempt);
      await evaluateIn(at, signedInAs("a"));
      const account = accountIn(await closes(attempt, at));
      const answer = await call("whoami", account);
      const pids = watch.watched().filter(({ stopped }) => !stopped).map(({ pid }) => pid);
      return { account, seen: { answer, reading: pids.length, withTheWindow: pids.includes(at.generation.pid) } };
    };
    const added = await readsAfter({ integration });
    await signedOutIn(world, added.account);
    const repaired = await readsAfter({ account: added.account });
    const alone = { answer: { result: { id: "a" }, observation: expect.anything() }, reading: 1, withTheWindow: false };
    expect({ added: added.seen, repaired: repaired.seen }).toEqual({ added: alone, repaired: alone });
  }, 120_000);

  test("repairs an account whose person is still signed in without a window", async () => {
    const { added, call, engine, watch } = await worldOf("no-window");
    const { account } = await added();
    await call("whoami", account);
    const starts = watch.watched().length;
    const ended = stateOf(await engine.ends(await engine.start({ account })));
    expect({ ended, starts: watch.watched().length - starts, answer: await call("whoami", account) }).toEqual({ ended: "connected", starts: 0, answer: expect.objectContaining({ result: { id: "a" } }) });
  }, 120_000);

  const isPersonA = { result: { id: "a" }, observation: expect.anything() };

  test("keeps a new sign-in of an added account and of a repaired one when Chrome is killed right after it is connected", async () => {
    const world = await worldOf("killed");
    const { added, call, engine, signsIn } = world;
    const { account } = await added();
    killedIn(world);
    const afterAdding = await call("whoami", account);
    await signedOutIn(world, account);
    const { end } = await signsIn(await engine.start({ account }), "a");
    killedIn(world);
    expect({ afterAdding, ended: stateOf(end), afterRepair: await call("whoami", account) }).toEqual({ afterAdding: isPersonA, ended: "connected", afterRepair: isPersonA });
  }, 120_000);

  test("keeps the sign-in of a repair that the person cancelled when Chrome is killed right after the next one is connected", async () => {
    const world = await worldOf("killed-cancelled");
    const { added, call, engine, windowOf } = world;
    const { account } = await added();
    await signedOutIn(world, account);
    const attempt = await engine.start({ account });
    await evaluateIn(await windowOf(attempt), signedInAs("a"));
    const first = stateOf(await engine.cancel(attempt));
    const next = await engine.start({ account });
    const second = stateOf(await engine.ends(next));
    killedIn(world);
    expect({ first, second, answer: await call("whoami", account) }).toEqual({ first: "cancelled", second: "connected", answer: isPersonA });
  }, 120_000);

  test("keeps the sign-in of a repair that ended while the site asked to wait when Chrome is killed right after the next one is connected", async () => {
    const seen = await behindFront(async (front) => {
      const world = await worldAt("killed-waiting", frontOrigin);
      const { added, call, engine, windowOf, closes } = world;
      const { account } = await added();
      await signedOutIn(world, account);
      const attempt = await engine.start({ account });
      const at = await windowOf(attempt);
      const limited: Rule = { matches: asksSession, answer: () => new Response(null, { status: 429, headers: { "retry-after": "8" } }) };
      const first = await front.during(limited, async () => {
        await evaluateIn(at, `void (location.href = "/next")`);
        await settles(async () => "cooldown" in (await engine.follow(attempt)), "The wait of the site");
        await evaluateIn(at, signedInAs("a"));
        return stateOf(await closes(attempt, at));
      });
      await settles(async () => stateOf(await engine.send({ account })) !== "Cooldown", "The end of the wait");
      const second = stateOf(await engine.ends(await engine.start({ account })));
      killedIn(world);
      return { first, second, answer: await call("whoami", account) };
    });
    expect(seen).toEqual({ first: "Cooldown", second: "connected", answer: isPersonA });
  }, 120_000);

  test.skipIf(process.platform !== "darwin")("does not connect when Chrome is killed at its end after the window, and connects at the next try, for a new account and for a repaired one", async () => {
    const site = await siteRunning();
    let kills = false;
    const killed: Array<number> = [];
    const around: Instrument = (_, chrome) =>
      Effect.as(
        Effect.addFinalizer(() =>
          Effect.sync(() => {
            if (!kills) return;
            process.kill(-chrome.pid, "SIGKILL");
            killed.push(chrome.pid);
            kills = false;
          }),
        ),
        chrome,
      );
    const world = await worldAt("killed-end", site.origin, undefined, { around });
    const { call, closes, engine, signsIn, windowOf } = world;
    const twice = async (target: Parameters<ConnectEngine["start"]>[0]) => {
      const attempt = await engine.start(target);
      const at = await windowOf(attempt);
      await evaluateIn(at, signedInAs("a"));
      kills = true;
      expect({ first: stateOf(await closes(attempt, at)), killed: killed.at(-1) }).toEqual({ first: "cancelled", killed: at.generation.pid });
      return (await signsIn(await engine.start(target), "a")).end;
    };
    const adding = await twice({ integration });
    const account = accountIn(adding);
    await signedOutIn(world, account);
    const repairing = await twice({ account });
    expect({ adding: stateOf(adding), repairing: stateOf(repairing), answer: await call("whoami", account) }).toEqual({ adding: "connected", repairing: "connected", answer: isPersonA });
  }, 120_000);

  test("knows the person again in a new session with another cookie value, although the probe sends that value", async () => {
    const recipe = siteRecipeWith({ "operations.session.request": { headers: { "x-csrf-token": "{csrf}" }, slots: { csrf: { from: "auth", value: "csrf" } } } });
    const { root, added, call, engine, watch } = await worldOf("session", new Map([[integration, recipe]]));
    const { account } = await added();
    await call("whoami", account);
    const reading = watch.watched().at(-1);
    const page = reading?.made[0];
    if (reading === undefined || page === undefined) throw new Error("No Chrome reads for the account.");
    const at = { generation: reading, page };
    const cookie = () => evaluateIn(at, `/(?:^|; )csrf=([^;]+)/.exec(document.cookie)?.[1] ?? "none"`);
    const scope = () => inFenceFile(root, "SELECT scope FROM identity");
    const before = { cookie: await cookie(), scope: scope() };
    const status = await evaluateIn(at, signedInAs("a"));
    const after = { cookie: await cookie(), scope: scope() };
    const cookies = [before.cookie, after.cookie];
    const ended = stateOf(await engine.ends(await engine.start({ account })));
    expect({ status, ended, cookies: new Set(cookies).size, none: cookies.includes("none"), scopes: [after.scope, scope()], stored: cookies.some((value) => JSON.stringify(scope()).includes(String(value))) }).toEqual({ status: 200, ended: "connected", cookies: 2, none: false, scopes: [before.scope, before.scope], stored: false });
  }, 120_000);

  test("removes the sign-in of another person before the window and after it, and then takes the right person", async () => {
    const { root, site, added, call, engine, watch, signsIn } = await worldOf("other");
    const { account } = await added();
    await call("whoami", account);
    const reading = watch.watched().at(-1);
    const page = reading?.made[0];
    if (reading === undefined || page === undefined) throw new Error("No Chrome reads for the account.");
    await evaluateIn({ generation: reading, page }, signedInAs("b"));
    const answer = await call("get_conversation", account, { id: "c-1" });
    const requests = (await Effect.runPromise(site.count("conversation"))).requests;
    const other = await signsIn(await engine.start({ account }), "b");
    const folders = foldersIn(root);
    const right = await signsIn(await engine.start({ account }), "a");
    expect({ answer, requests, other, folders, right: [right.before, stateOf(right.end)], after: await call("whoami", account) }).toEqual({
      answer: "SessionChanged",
      requests: 0,
      other: { before: 401, end: { error: "AccountIdentityMismatch" } },
      folders: [],
      right: [401, "connected"],
      after: expect.objectContaining({ result: { id: "a" } }),
    });
  }, 180_000);

  test.each([
    ["nobody signed in", "cancelled"],
    ["the person cancelled before the window opened", "cancelled"],
    ["another person signed in", "AccountIdentityMismatch"],
  ] as const)("leaves no Chrome of a disconnected account after a repair: %s", async (way, end) => {
    const { root, added, engine, watch, windowOf, closes, signsIn } = await worldOf(`disconnected-${end}`);
    const { account } = await added();
    const [folder = ""] = foldersIn(root);
    const noChrome = () => until(async () => (await holdersIn(root, folder)) === 0);
    await callAction(engine.target, "account disconnect", { account });
    const before = await noChrome();
    await removeOnceReleased(accountLayout(root, folder).root);
    const starts = watch.watched().length;
    const attempt = await engine.start({ account });
    const ways = {
      "nobody signed in": async () => closes(attempt, await windowOf(attempt)),
      "the person cancelled before the window opened": async () => {
        await settles(async () => watch.watched().length > starts && (await holdersIn(root, folder)) > 0, "The start of Chrome");
        return engine.cancel(attempt);
      },
      "another person signed in": async () => (await signsIn(attempt, "b")).end,
    };
    const ended = stateOf(await ways[way]());
    expect({ before, started: watch.watched().length > starts, ended, after: await noChrome(), listed: (await engine.list()).accounts.map(({ state }) => state) }).toEqual({ before: true, started: true, ended: end, after: true, listed: ["disconnected"] });
  }, 120_000);

  test("a deletion ends the repair of a disconnected account in its open window, and leaves no folder, key, person or Chrome", async () => {
    const { root, added, engine, windowOf } = await worldOf("deleted");
    const { account } = await added();
    const [folder = ""] = foldersIn(root);
    const noChrome = () => until(async () => (await holdersIn(root, folder)) === 0);
    await callAction(engine.target, "account disconnect", { account });
    const before = await noChrome();
    await removeOnceReleased(accountLayout(root, folder).root);
    const attempt = await engine.start({ account });
    await evaluateIn(await windowOf(attempt), signedInAs("a"));
    const deleted = await callAction(engine.target, "account delete-data", { account, classes: ["mirror", "browser"] });
    const end = stateOf(await engine.ends(attempt));
    const left = { folders: foldersIn(root), keys: keysIn(root), people: inFenceFile(root, "SELECT account FROM identity"), chromes: await holdersIn(root, folder) };
    expect({ before, deleted, end, left, listed: await engine.list() }).toEqual({ before: true, deleted: expect.objectContaining({ account, state: "erased" }), end: "cancelled", left: { folders: [], keys: [], people: [], chromes: 0 }, listed: { accounts: [] } });
  }, 120_000);

  test("ends as cancelled by the window when nobody signs in, although the probe needs a cookie that only a sign-in sets, and leaves nothing", async () => {
    const recipe = siteRecipeWith({ "operations.session.request": { headers: { "x-csrf-token": "{csrf}" }, slots: { csrf: { from: "auth", value: "csrf" } } } });
    const { root, site, engine, windowOf, closes } = await worldOf("nobody", new Map([[integration, recipe]]));
    const attempt = await engine.start({ integration });
    const end = await closes(attempt, await windowOf(attempt));
    expect({ end, left: await settledIn(root), probes: await Effect.runPromise(site.requestsAt("origin", "session")) }).toEqual({ end: { state: "cancelled", attempt, by: "window" }, left: nothing, probes: 0 });
  }, 120_000);

  test("ends a cancelled sign-in at once while its Chrome still starts, and no window and no file of it is there later", async () => {
    const { root, engine, watch } = await worldOf("cancel");
    const attempt = await engine.start({ integration });
    await settles(async () => watch.watched().length > 0, "The start of Chrome");
    const at = performance.now();
    const cancelled = stateOf(await engine.cancel(attempt));
    const answeredIn = performance.now() - at;
    const left = await settledIn(root);
    const starts = watch.watched().length;
    await Bun.sleep(3_000);
    expect({ cancelled, atOnce: answeredIn < 1_000, left, later: [watch.watched().length - starts, watch.watched().every(({ stopped }) => stopped), foldersIn(root)] }).toEqual({ cancelled: "cancelled", atOnce: true, left: nothing, later: [0, true, []] });
  }, 120_000);

  test("leaves no folder, store, key, row or Chrome after the engine was killed with an open window and has started again", async () => {
    const root = scratch("connect-chrome-killed");
    await siteRunning();
    const target = testEndpoint(scratch("connect-chrome-endpoint"));
    const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "..", "connect-engine.ts"), root, JSON.stringify(target)], { stdin: "ignore", stdout: "pipe", stderr: "inherit" });
    closers.push(async () => {
      child.kill("SIGKILL");
      await child.exited;
    });
    await child.stdout.getReader().read();
    await callAction(target, "account connect", { integration });
    await settles(async () => JSON.stringify(await callAction(target, "account list", {})).includes("waiting"), "The sign-in window");
    const [folder = ""] = foldersIn(root);
    const open = [(await holdersIn(root, folder)) > 0, storesIn(root).length, keysIn(root).length];
    child.kill("SIGKILL");
    await child.exited;
    const engine = await connectEngineAt(root, chromeBrowser(root), { chromes: "installed" });
    closers.push(engine.stop);
    expect({ open, left: await settledIn(root), holders: await holdersIn(root, folder), listed: await engine.list() }).toEqual({ open: [true, 1, 1], left: nothing, holders: 0, listed: { accounts: [] } });
  }, 120_000);
});

describe("a sign-in that the engine notices", () => {
  const recipes = new Map([[integration, siteRecipeWith({ "auth.checkpoint": [{ location: "/checkpoint/challenge" }], "auth.signedOut": [{ location: "/login" }] })]]);

  type At = Awaited<ReturnType<World["windowOf"]>>;

  const goes = async (at: At, address: string) => {
    await evaluateIn(at, `void (location.href = ${JSON.stringify(address)})`);
    await settles(async () => (await evaluateIn(at, "document.readyState === 'complete' && location.pathname + location.search")) === address, `The page ${address}`);
  };

  const throughStandstill = 45_000;

  const signals = process.platform !== "win32";

  const Created = Schema.Struct({ targetId: Schema.String });

  const Targets = Schema.Struct({ targetInfos: Schema.Array(Created) });

  const probesAt = (site: Awaited<ReturnType<typeof siteRunning>>) => Effect.runPromise(site.requestsAt("origin", "session"));

  const signsInAt = async ({ engine, windowOf }: World, attempt: string, query: string, reaches: (step: string) => void = () => {}, within?: number) => {
    const at = await windowOf(attempt);
    reaches("the login page loads");
    await goes(at, "/login");
    reaches("the person signs in");
    await evaluateIn(at, `void (location.href = "/login/finish?${query}")`);
    reaches("the window closes by itself and the account connects");
    return engine.ends(attempt, within);
  };

  const signedOutIn = async ({ watch, call }: World, account: string) => {
    await call("whoami", account);
    const generation = watch.watched().at(-1);
    const page = generation?.made[0];
    if (generation === undefined || page === undefined) throw new Error("No Chrome reads for the account.");
    await evaluateIn({ generation, page }, `fetch("/session", { method: "DELETE" }).then(({ status }) => status)`);
  };

  test.each([
    ["with a navigation", `location.href = "/login/finish?account=a"`],
    ["in a popup", `open("/login/finish?account=a&popup", "sign-in", "popup,width=480,height=640")`],
  ])("%s connects the account without a click by the person, and the next call gets its answer", async (_, signIn) => {
    const { engine, windowOf, call } = await worldOf("noticed", recipes);
    const attempt = await engine.start({ integration });
    const at = await windowOf(attempt);
    await goes(at, "/login");
    await evaluateIn(at, `void (${signIn})`);
    const account = accountIn(await engine.ends(attempt));
    expect(await call("whoami", account)).toEqual(expect.objectContaining({ result: { id: "a" } }));
  }, 120_000);

  test("keeps the sign-in of an added account and of a repaired one when the window closes by itself and Chrome is killed right after it is connected", async () => {
    const world = await worldOf("killed-noticed", recipes);
    const { engine, call } = world;
    const account = accountIn(await signsInAt(world, await engine.start({ integration }), "account=a"));
    killedIn(world);
    const afterAdding = await call("whoami", account);
    await signedOutIn(world, account);
    const ended = stateOf(await signsInAt(world, await engine.start({ account }), "account=a"));
    killedIn(world);
    const answered = expect.objectContaining({ result: { id: "a" } });
    expect({ afterAdding, ended, afterRepair: await call("whoami", account) }).toEqual({ afterAdding: answered, ended: "connected", afterRepair: answered });
  }, 120_000);

  const isAda = (answer: unknown) => Reflect.get(Object(Reflect.get(Object(answer), "result")), "id") === "a";

  const rounds = Number(process.env["OWNMCP_SIGN_IN_ROUNDS"] ?? 1);

  const lostIn = async (site: Awaited<ReturnType<typeof siteRunning>>, round: number) => {
    const record = windowRecord();
    const probes = await probesAt(site);
    let [cookie, step] = ["without an end", ""];
    const reaches = (next: string) => {
      step = next;
      record.notes(`-- the cookie ${cookie}: ${next}`);
    };
    const started = (root?: string) => worldAt(`kept-${round}`, site.origin, recipes, { root, around: record.over(plain) });
    let world = await started();
    const told = async (what: string) =>
      [
        `Round ${round}, the cookie ${cookie}, at the step "${step}": ${what}`,
        `Probes at the site in this round: ${(await probesAt(site)) - probes}`,
        "Replies of the engine:",
        ...world.engine.replies.slice(-12),
        "Log of the engine:",
        ...world.engine.logs,
        ...(await record.report()),
      ].join("\n");
    const restarts = async (account: string) => {
      reaches("the engine starts again");
      await world.engine.stop();
      world = await started(world.root);
      reaches("the next call answers");
      return world.call("whoami", account);
    };
    const signsIn = async (target: Parameters<ConnectEngine["start"]>[0], query: string) => {
      reaches("the window opens");
      const end = await signsInAt(world, await world.engine.start(target), query, reaches, throughStandstill);
      const account = "account" in end ? end.account : undefined;
      const answer = account === undefined ? undefined : await restarts(account);
      return { account: isAda(answer) ? account : undefined, seen: JSON.stringify({ end, answer }) };
    };
    try {
      const first = await signsIn({ integration }, "account=a");
      if (first.account === undefined) return [await told(first.seen)];
      cookie = "with an end";
      reaches("the person signs out");
      await signedOutIn(world, first.account);
      const second = await signsIn({ account: first.account }, "account=a&lasting");
      return second.account === undefined ? [await told(second.seen)] : [];
    } catch (cause) {
      throw new Error(await told(cause instanceof Error ? cause.message : String(cause)), { cause });
    } finally {
      await world.engine.stop();
    }
  };

  test(`is still there after the engine closed the window and has started again, with a cookie without an end and with one that has an end, ${rounds} times`, async () => {
    const site = await siteRunning();
    const lost: Array<string> = [];
    for (let round = 1; round <= rounds; round++) lost.push(...(await lostIn(site, round)));
    expect(lost).toEqual([]);
  }, 60_000 + rounds * 60_000);

  test("is still there in three reads of one Chrome and in two of the next one, with a cookie without an end", async () => {
    const world = await worldOf("reads-again", recipes);
    const { account } = await world.added();
    const reads = async (times: number) => {
      const answers: Array<boolean> = [];
      for (let time = 0; time < times; time += 1) answers.push(isAda(await world.call("whoami", account)));
      return { answers, reader: world.watch.watched().at(-1) };
    };
    const first = await reads(3);
    await Effect.runPromise(Effect.ignore(first.reader?.chrome.call("Browser.close") ?? Effect.void));
    await settles(async () => (await holdersIn(world.root, account)) === 0, "The end of the first Chrome");
    const next = await reads(2);
    expect({ first: first.answers, next: next.answers, another: next.reader !== undefined && next.reader.pid !== first.reader?.pid }).toEqual({ first: [true, true, true], next: [true, true], another: true });
  }, 120_000);

  test.skipIf(!signals).each([8, 20])("connects although Chrome stands still for %i seconds right after the sign-in, and the session is still there after a restart of the engine", async (seconds) => {
    const site = await siteRunning();
    const time = passing();
    const { root, engine, windowOf } = await worldAt(`stands-still-${seconds}`, site.origin, recipes, { clock: time.clock });
    const attempt = await engine.start({ integration });
    const at = await windowOf(attempt);
    await goes(at, "/login");
    await evaluateIn(at, `void (location.href = "/login/finish?account=a")`);
    await settles(async () => (await evaluateIn(at, "location.pathname")) === "/home", "The page after the sign-in");
    process.kill(at.generation.pid, "SIGSTOP");
    try {
      await time.passSeconds(seconds);
    } finally {
      process.kill(at.generation.pid, "SIGCONT");
    }
    const account = accountIn(await engine.ends(attempt, throughStandstill));
    await engine.stop();
    const again = await worldAt("stood-still", site.origin, recipes, { root });
    expect(isAda(await again.call("whoami", account))).toBe(true);
  }, 120_000);

  test.each([
    { page: "an empty page", late: 1, pages: 1, all: 3 },
    { page: "the hidden tab of the site", late: 2, pages: 2, all: 4 },
  ])("closes $page that Chrome names only 8 seconds later, and the pages of the next check too", async ({ late: number, pages, all }) => {
    const site = await siteRunning();
    const time = passing();
    let watches = false;
    const named: Array<string> = [];
    const late: Instrument = (_, chrome) => {
      const call: Generation["call"] = (method, params, sessionId, within) =>
        Effect.suspend(() => {
          const answered = chrome.call(method, params, sessionId, within);
          if (!watches || method !== "Target.createTarget") return answered;
          return Effect.tap(answered, (created) => {
            named.push(Schema.decodeUnknownSync(Created)(created).targetId);
            return named.length === number ? Effect.sleep(Duration.seconds(8)) : Effect.void;
          });
        });
      return Effect.succeed({ ...chrome, call });
    };
    const { engine, windowOf } = await worldAt("late-tab", site.origin, recipes, { around: late, clock: time.clock });
    const attempt = await engine.start({ integration });
    const at = await windowOf(attempt);
    const open = async () => Schema.decodeUnknownSync(Targets)(await Effect.runPromise(at.generation.chrome.call("Target.getTargets", { filter: [{}] }))).targetInfos.filter(({ targetId }) => named.includes(targetId)).length;
    const probes = await probesAt(site);
    watches = true;
    await goes(at, "/home");
    await time.waits(8_000);
    const measureBy = Date.now() + 2_000;
    while ((await open()) > pages && Date.now() < measureBy) await Bun.sleep(20);
    const during = await open();
    await time.passSeconds(12);
    await settles(async () => (await probesAt(site)) > probes, "The next check");
    await Bun.sleep(1_000);
    expect({ during, after: await open(), named: named.length, state: stateOf(await engine.follow(attempt)) }).toEqual({ during: pages, after: 0, named: all, state: "waiting" });
  }, 120_000);

  test.skipIf(!signals || rounds < 2)("goes on after the computer slept for 120 seconds during a check, and connects the person who then signs in", async () => {
    const seen = await behindFront(async (front) => {
      const root = scratch("connect-chrome-slept");
      const target = testEndpoint(scratch("connect-chrome-endpoint"));
      const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "..", "connect-engine.ts"), root, JSON.stringify(target)], { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
      closers.push(async () => {
        child.kill("SIGKILL");
        await child.exited;
      });
      const output = child.stdout.getReader();
      const line = async () => new TextDecoder().decode((await output.read()).value).trim();
      await line();
      const evaluated = (expression: string) => {
        child.stdin.write(`${expression}\n`);
        child.stdin.flush();
        return line();
      };
      const { attempt } = decodeState(await callAction(target, "account connect", { integration }));
      const stateNow = async () => {
        const reply = await actionOver(target, "account connect", { form: "follow", attempt });
        if (Result.isFailure(reply)) return reply.failure._tag;
        const state = decodeState(reply.success);
        return state.state === "waiting" ? `waiting, ${state.finish}` : state.state;
      };
      await settles(async () => (await stateNow()).startsWith("waiting"), "The sign-in window");
      await settles(async () => (await evaluated("location.origin")) === frontOrigin, "The page of the sign-in window");
      const { rule, reachedBy, release } = withheldOnce((method, url) => method === "GET" && url.pathname === "/session");
      return front.during(rule, async () => {
        await evaluated(`void (location.href = "/next")`);
        await reachedBy(new Promise(() => {}));
        const [folder = ""] = foldersIn(root);
        const { pid }: { readonly pid: number } = JSON.parse(readFileSync(accountLayout(root, folder).record, "utf8"));
        process.kill(-pid, "SIGSTOP");
        try {
          process.kill(child.pid, "SIGSTOP");
          await Bun.sleep(120_000);
          process.kill(child.pid, "SIGCONT");
          await Bun.sleep(3_000);
        } finally {
          process.kill(child.pid, "SIGCONT");
          process.kill(-pid, "SIGCONT");
        }
        release();
        await Bun.sleep(10_000);
        const awake = await stateNow();
        await evaluated(`void (location.href = "/login/finish?account=a")`);
        let end = await stateNow();
        for (const deadline = Date.now() + throughStandstill; Date.now() < deadline && (end.startsWith("waiting") || end === "checking"); end = await stateNow()) await Bun.sleep(500);
        return { awake, end };
      });
    });
    expect(seen).toEqual({ awake: "waiting, automatic", end: "connected" });
  }, 300_000);

  test.skipIf(rounds < 2).each([...(signals ? (["never goes on"] as const) : []), "goes on after the last check"] as const)("ends with the next step to sign in again when the Chrome of the sign-in window falls silent during a repair and %s, and that Chrome is ended", async (silence) => {
    const site = await siteRunning();
    let [silent, asked] = [false, 0];
    const around: Instrument = (_, chrome) => {
      const call: Generation["call"] = (method, params, sessionId, within = Duration.seconds(15)) =>
        Effect.suspend(() => {
          if (!silent || (method !== "Target.createTarget" && method !== "Browser.getVersion")) return chrome.call(method, params, sessionId, within);
          if (method === "Browser.getVersion") asked += 1;
          if (asked === 10) silent = false;
          return Effect.andThen(Effect.sleep(within), new NoAnswer({ method }));
        });
      return Effect.succeed({ ...chrome, call });
    };
    const world = await worldAt("silent", site.origin, recipes, { around });
    const { root, engine, windowOf, call } = world;
    const { account } = await world.added();
    const [folder = ""] = foldersIn(root);
    await signedOutIn(world, account);
    const attempt = await engine.start({ account });
    const at = await windowOf(attempt);
    silent = silence === "goes on after the last check";
    await goes(at, "/home");
    if (silence === "never goes on") process.kill(at.generation.pid, "SIGSTOP");
    await engine.ends(attempt, 200_000);
    const end: unknown = JSON.parse(engine.replies.at(-1) ?? "null");
    const ended = await until(async () => (await holdersIn(root, folder)) === 0);
    expect({ end, ended, next: await call("whoami", account) }).toEqual({ end: { _tag: "SessionUnavailable", signIn: true }, ended: true, next: "SignedOut" });
  }, 300_000);

  test.skipIf(rounds < 2)("asks at most three times while a person types for two minutes at a page that no recipe declares, and the text stays", async () => {
    const seen = await behindFront(async (front) => {
      const { engine, windowOf } = await worldAt("noticed-types", frontOrigin, recipes);
      const attempt = await engine.start({ integration });
      const at = await windowOf(attempt);
      let [loads, probes] = [0, 0];
      const page: Rule = { matches: (method, url) => method === "GET" && url.pathname === "/two-step", answer: () => ((loads += 1), new Response(`<!doctype html><title>Code</title><input autofocus>`, { headers: { "content-type": "text/html" } })) };
      const probe: Rule = { matches: asksSession, answer: (forward) => ((probes += 1), forward()) };
      return front.during(page, () =>
        front.during(probe, async () => {
          await goes(at, "/two-step");
          const { chrome } = at.generation;
          const { sessionId } = Schema.decodeUnknownSync(Schema.Struct({ sessionId: Schema.String }))(await Effect.runPromise(chrome.call("Target.attachToTarget", { targetId: at.page, flatten: true })));
          await Effect.runPromise(chrome.call("Emulation.setFocusEmulationEnabled", { enabled: true }, sessionId));
          await evaluateIn(at, `document.querySelector("input").focus()`);
          let typed = "";
          for (const until = Date.now() + 120_000; Date.now() < until; await Bun.sleep(500)) {
            const letter = String.fromCharCode(97 + (typed.length % 26));
            await Effect.runPromise(chrome.call("Input.insertText", { text: letter }, sessionId));
            typed += letter;
          }
          const text = await evaluateIn(at, `document.querySelector("input").value`);
          return { loads, asked: probes > 0 && probes <= 3, kept: typed.length > 100 && text === typed, reply: await engine.follow(attempt) };
        }),
      );
    });
    expect(seen).toEqual({ loads: 1, asked: true, kept: true, reply: expect.objectContaining({ state: "waiting", finish: "automatic" }) });
  }, 300_000);

  test("is still there after a stop of the engine during the check, and the next call answers without a new sign-in", async () => {
    const seen = await behindFront(async (front) => {
      const world = await worldAt("noticed-stop", frontOrigin, recipes);
      const { account } = await world.added();
      await signedOutIn(world, account);
      const attempt = await world.engine.start({ account });
      const at = await world.windowOf(attempt);
      const { rule, reachedBy, release } = withheldOnce(asksSession);
      await front.during(rule, async () => {
        await goes(at, "/login");
        await evaluateIn(at, `void (location.href = "/login/finish?account=a")`);
        await reachedBy(new Promise(() => {}));
        await world.engine.stop();
        release();
      });
      const next = await worldAt("noticed-stopped", frontOrigin, recipes, { root: world.root });
      return isAda(await next.call("whoami", account));
    });
    expect(seen).toBe(true);
  }, 120_000);

  test("waits at a security check with no request, and connects once the person has passed it", async () => {
    const { site, engine, windowOf } = await worldOf("noticed-check", recipes);
    const attempt = await engine.start({ integration });
    const at = await windowOf(attempt);
    const before = await probesAt(site);
    await goes(at, "/login");
    await goes(at, "/checkpoint/challenge/1");
    await Bun.sleep(3_000);
    const during = [stateOf(await engine.follow(attempt)), (await probesAt(site)) - before];
    await evaluateIn(at, `void (location.href = "/login/finish?account=a")`);
    expect({ during, end: stateOf(await engine.ends(attempt)) }).toEqual({ during: ["waiting", 0], end: "connected" });
  }, 120_000);

  test("of another person during a repair closes the window too, and ends with AccountIdentityMismatch", async () => {
    const world = await worldOf("noticed-other", recipes);
    const account = accountIn(await signsInAt(world, await world.engine.start({ integration }), "account=a"));
    await signedOutIn(world, account);
    expect(await signsInAt(world, await world.engine.start({ account }), "account=b")).toEqual({ error: "AccountIdentityMismatch" });
  }, 120_000);

  test("started by an assistant after a call without the cookie that only a sign-in sets connects the account, and the next call of the assistant gets its answer", async () => {
    const needsCookie = siteRecipeWith({ "auth.signedOut": [{ location: "/login" }], "operations.session.request": { headers: { "x-csrf-token": "{csrf}" }, slots: { csrf: { from: "auth", value: "csrf" } } } });
    const world = await worldOf("assistant", new Map([[integration, needsCookie]]));
    const { account } = await world.added();
    const { outcome } = await assistantAt(world.engine.target);
    await outcome("whoami", { account });
    const generation = world.watch.watched().at(-1);
    if (generation === undefined) throw new Error("No Chrome reads for the account.");
    await Effect.runPromise(generation.chrome.call("Storage.clearCookies", {}));
    const signedOut = await outcome("whoami", { account });
    const started = await outcome("ownmcp_account_connect", { account });
    const attempt = String(Reflect.get(Object(started), "attempt"));
    const end = await signsInAt(world, attempt, "account=a");
    expect({ signedOut, end, followed: await outcome("ownmcp_account_connect", { form: "follow", attempt }), next: await outcome("whoami", { account }) }).toEqual({ signedOut: "SignedOut", end: { state: "connected", attempt, account }, followed: { state: "connected", attempt, account }, next: { id: "a" } });
  }, 120_000);

  test("gets one request when the site answers it with a 429 beside the window: the person closes the window, and the next sign-in opens none", async () => {
    const seen = await behindFront(async (front) => {
      const { engine, watch, windowOf, closes } = await worldAt("pause-add", frontOrigin);
      let probes = 0;
      const limited: Rule = { matches: asksSession, answer: () => ((probes += 1), new Response(null, { status: 429, headers: { "retry-after": "600" } })) };
      return front.during(limited, async () => {
        const attempt = await engine.start({ integration });
        const at = await windowOf(attempt);
        await evaluateIn(at, `void (location.href = "/next")`);
        const told = await until(async () => "cooldown" in (await engine.follow(attempt)));
        const end = stateOf(await closes(attempt, at));
        const starts = watch.watched().length;
        const next = stateOf(await engine.send({ integration }));
        return { told, end, next, probes, starts: watch.watched().length - starts };
      });
    });
    expect(seen).toEqual({ told: true, end: "Cooldown", next: "Cooldown", probes: 1, starts: 0 });
  }, 120_000);

  test("opens no window when the site answers the check before it with a 429, and the Chrome that reads for the account stays", async () => {
    const seen = await behindFront(async (front) => {
      const { engine, watch, added, call } = await worldAt("pause-repair", frontOrigin);
      const { account } = await added();
      await call("whoami", account);
      const starts = watch.watched().length;
      const limited: Rule = { matches: asksSession, answer: () => new Response(null, { status: 429, headers: { "retry-after": "600" } }) };
      const end = await front.during(limited, async () => stateOf(await engine.ends(await engine.start({ account }))));
      return { end, next: stateOf(await engine.send({ account })), call: await call("whoami", account), starts: watch.watched().length - starts, reads: watch.watched().at(-1)?.stopped === false };
    });
    expect(seen).toEqual({ end: "Cooldown", next: "Cooldown", call: "Cooldown", starts: 0, reads: true });
  }, 120_000);

  test("opens no window when a running call gets a 429 after the check before the window", async () => {
    const reading = versionHeld(1, "before");
    const seen = await behindFront(async (front) => {
      const { engine, watch, added, call } = await worldAt("pause-late", frontOrigin, undefined, { intercept: reading.intercept });
      const { account } = await added();
      await call("whoami", account);
      const starts = watch.watched().length;
      const site = gate();
      const limited: Rule = {
        matches: (_, url) => url.pathname === "/api/conversations/c-1",
        answer: async () => {
          await Effect.runPromise(site.wait);
          return new Response(null, { status: 429, headers: { "retry-after": "600" } });
        },
      };
      const looked = Promise.withResolvers<void>();
      const signedOut: Rule = {
        matches: asksSession,
        answer: () => {
          reading.arm();
          looked.resolve();
          return new Response(null, { status: 401 });
        },
      };
      return front.during(limited, async () => {
        const calling = call("get_conversation", account, { id: "c-1" });
        await site.reached;
        return front.during(signedOut, async () => {
          const attempt = await engine.start({ account });
          await looked.promise;
          await Bun.sleep(1_000);
          site.open();
          const answer = await calling;
          reading.open();
          return { answer, end: stateOf(await engine.ends(attempt)), starts: watch.watched().length - starts };
        });
      });
    });
    expect(seen).toEqual({ answer: "Cooldown", end: "Cooldown", starts: 0 });
  }, 120_000);

  test("is asked for in a tab that nobody sees: one window is on the screen during a check, and a click on its cross cancels the sign-in", async () => {
    const seen = await behindFront(async (front) => {
      const { engine, windowOf, closes } = await worldAt("noticed-hidden", frontOrigin, recipes);
      const attempt = await engine.start({ integration });
      const at = await windowOf(attempt);
      const { rule, reachedBy, release } = withheldOnce((method, url) => method === "GET" && url.pathname === "/session");
      const during = await front.during(rule, () =>
        onScreen(async ({ mostOf }) => {
          await goes(at, "/home");
          await reachedBy(engine.ends(attempt));
          await Bun.sleep(1_000);
          return { windows: await mostOf(at.generation.pid), pages: (await pagesIn(at.generation)).length };
        }),
      );
      release();
      return { during, end: await closes(attempt, at), attempt };
    });
    expect(seen).toEqual({ during: { windows: 1, pages: 1 }, end: { state: "cancelled", attempt: seen.attempt, by: "window" }, attempt: seen.attempt });
  }, 120_000);

  test.each([
    ["signed out", (forward: () => Promise<Response>) => forward()],
    ["a 429", async () => new Response("{}", { status: 429, headers: { "retry-after": "600" } })],
  ] as const)("asks the site nothing more after an answer with %s, although its start page asks by itself", async (_, answer) => {
    const seen = await behindFront(async (front) => {
      const { engine, windowOf } = await worldAt("noticed-polls", frontOrigin, recipes);
      const attempt = await engine.start({ integration });
      const at = await windowOf(attempt);
      let [loads, news, probes] = [0, 0, 0];
      const start: Rule = { matches: (method, url) => method === "GET" && url.pathname === "/", answer: () => ((loads += 1), new Response(`<!doctype html><title>News</title><script>setInterval(() => fetch("/news"), 100)</script>`, { headers: { "content-type": "text/html" } })) };
      const told: Rule = { matches: (_method, url) => url.pathname === "/news", answer: () => ((news += 1), new Response(null, { status: 204 })) };
      const probe: Rule = { matches: (method, url) => method === "GET" && url.pathname === "/session", answer: (forward) => ((probes += 1), answer(forward)) };
      return front.during(start, () =>
        front.during(told, () =>
          front.during(probe, async () => {
            await goes(at, "/home");
            await settles(async () => probes > 0, "The check beside the window");
            await Bun.sleep(1_500);
            const before = news;
            await Bun.sleep(3_000);
            await engine.cancel(attempt);
            return { loads, probes, later: news - before };
          }),
        ),
      );
    });
    expect(seen).toEqual({ loads: 1, probes: 1, later: 0 });
  }, 120_000);

  const mail = "mailto:a@example.com";

  const askingForMail = {
    "a redirect": () => new Response(null, { status: 302, headers: { location: mail } }),
    "a script": () => new Response(`<!doctype html><title>Mail</title><script>location.href = "${mail}"</script>`, { headers: { "content-type": "text/html" } }),
  };

  const isStartPage = (method: string, url: URL) => method === "GET" && url.pathname === "/";

  test.skipIf(process.platform !== "linux").each(Object.entries(askingForMail))("starts no mail program from the tab beside the window when the start page asks for one by %s", async (way, answer) => {
    const programs = scratch("connect-chrome-programs");
    const started = path.join(programs, "started");
    writeFileSync(path.join(programs, "xdg-email"), `#!/bin/sh\necho "$1" >> "${started}"\n`, { mode: 0o755 });
    const seen = await withEnvironment({ PATH: `${programs}:${process.env["PATH"] ?? ""}` }, () =>
      behindFront(async (front) => {
        const { engine, windowOf } = await worldAt(`no-mail-${way.replaceAll(" ", "-")}`, frontOrigin, recipes);
        const at = await windowOf(await engine.start({ integration }));
        let asked = 0;
        return front.during({ matches: isStartPage, answer: () => ((asked += 1), answer()) }, async () => {
          await goes(at, "/home");
          await settles(async () => asked > 0, "The tab beside the window");
          await Bun.sleep(2_000);
          return existsSync(started) ? readFileSync(started, "utf8") : "nothing";
        });
      }),
    );
    expect(seen).toBe("nothing");
  }, 120_000);

  const loggedIn = async ({ chrome }: At["generation"], targetId: string) => {
    const entries: Array<string> = [];
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const events = yield* chrome.events;
          const { sessionId } = yield* Effect.flatMap(chrome.call("Target.attachToTarget", { targetId, flatten: true }), Schema.decodeUnknownEffect(Schema.Struct({ sessionId: Schema.String })));
          yield* Effect.forkScoped(
            Effect.forever(
              Effect.map(PubSub.take(events), ({ method, params, sessionId: from }) => {
                if (method === "Log.entryAdded" && from === sessionId) entries.push(Schema.decodeUnknownSync(Schema.Struct({ entry: Schema.Struct({ text: Schema.String }) }))(params).entry.text);
              }),
            ),
          );
          yield* chrome.call("Log.enable", {}, sessionId);
          yield* Effect.sleep("1 second");
        }),
      ),
    );
    return entries;
  };

  const startPageHeaders = () => {
    const asked: Array<string> = [];
    const fetched = ["sec-fetch-user", "sec-fetch-site", "sec-fetch-mode", "sec-fetch-dest"];
    const rule: Rule = {
      matches: (method, url, headers) => (isStartPage(method, url) && asked.push(fetched.map((name) => headers.get(name)).join(" ")), false),
      answer: (forward) => forward(),
    };
    return { asked, rule };
  };

  test("asks for the start page with the same headers in the window and in the tab that reads", async () => {
    const { asked, rule } = startPageHeaders();
    const answer = await behindFront(async (front) => {
      const world = await worldAt("same-headers", frontOrigin, recipes);
      return front.during(rule, async () => {
        const { account } = await world.added();
        return isAda(await world.call("whoami", account));
      });
    });
    expect({ answer, several: asked.length > 1, asked: [...new Set(asked)] }).toEqual({ answer: true, several: true, asked: ["?1 none navigate document"] });
  }, 120_000);

  test("asks for the start page with the same headers in the tab beside the window", async () => {
    const { asked, rule } = startPageHeaders();
    await behindFront(async (front) => {
      const { engine, windowOf } = await worldAt("same-headers-beside", frontOrigin, recipes);
      const at = await windowOf(await engine.start({ integration }));
      await front.during(rule, async () => {
        await goes(at, "/home");
        await settles(async () => asked.length > 0, "The tab beside the window");
      });
    });
    expect([...new Set(asked)]).toEqual(["?1 none navigate document"]);
  }, 120_000);

  test("refuses the mail program to the start page in the tab that reads for the account, and the read answers", async () => {
    const seen = await behindFront(async (front) => {
      const world = await worldAt("reads-without-mail", frontOrigin, recipes);
      const { account } = await world.added();
      killedIn(world);
      const answer = await front.during({ matches: isStartPage, answer: askingForMail["a script"] }, () => world.call("whoami", account));
      const reading = world.watch.watched().at(-1);
      if (reading === undefined) throw new Error("No Chrome reads for the account.");
      return { ada: isAda(answer), entries: (await loggedIn(reading, reading.made[0] ?? "")).filter((text) => text.includes("mailto:")) };
    });
    expect(seen).toEqual({ ada: true, entries: [expect.stringContaining("Not allowed to launch 'mailto:'")] });
  }, 120_000);

  const readRefused = (refused: string) => {
    let refuses = false;
    return behindFront(async (front) => {
      const world = await worldAt(`refuses-${refused}`, frontOrigin, recipes, {
        intercept: (_, chrome) => (method, ...rest) => (refuses && method === refused ? Effect.fail(new Refused({ method, detail: "The test refuses it." })) : chrome.call(method, ...rest)),
      });
      const { account } = await world.added();
      killedIn(world);
      refuses = true;
      let asked = 0;
      const answer = await front.during({ matches: isStartPage, answer: (forward) => ((asked += 1), forward()) }, () => world.call("whoami", account));
      refuses = false;
      return { answer, asked, next: isAda(await world.call("whoami", account)) };
    });
  };

  test.each(["Log.enable", "Browser.setDownloadBehavior"])("does not open the start page for a read when Chrome refuses %s", async (refused) => {
    expect(await readRefused(refused)).toEqual({ answer: "SessionUnavailable", asked: 0, next: true });
  }, 120_000);

  test("ends the read when Chrome refuses to close the empty page, and asks for the start page at most once", async () => {
    const { asked, ...seen } = await readRefused("Target.closeTarget");
    expect({ ...seen, again: asked > 1 }).toEqual({ answer: "SessionUnavailable", next: true, again: false });
  }, 120_000);

  test("saves no file from the start page in the tab that reads for the account", async () => {
    const downloads = scratch("connect-chrome-unasked-downloads");
    const seen = await behindFront(async (front) => {
      const world = await worldAt("reads-without-download", frontOrigin, recipes);
      const { account } = await world.added();
      killedIn(world);
      await until(async () => (await holdersIn(world.root, account)) === 0);
      const preferences = path.join(accountLayout(world.root, account).profile, "Default", "Preferences");
      const written: unknown = JSON.parse(readFileSync(preferences, "utf8"));
      writeFileSync(preferences, JSON.stringify(Object.assign({}, written, { download: { default_directory: downloads, prompt_for_download: false, directory_upgrade: true } })));
      let asked = 0;
      const file = () => ((asked += 1), new Response("file", { headers: { "content-type": "application/octet-stream", "content-disposition": 'attachment; filename="file.txt"' } }));
      const answer = await front.during({ matches: isStartPage, answer: file }, () => world.call("whoami", account));
      return { answer, asked: asked > 0, saved: readdirSync(downloads) };
    });
    expect(seen).toEqual({ answer: "NetworkUnavailable", asked: true, saved: [] });
  }, 120_000);

  test("leaves the downloads of the person as they are after a check", async () => {
    const { site, engine, windowOf } = await worldOf("noticed-download", recipes);
    const folder = scratch("connect-chrome-downloads");
    const attempt = await engine.start({ integration });
    const at = await windowOf(attempt);
    await Effect.runPromise(at.generation.chrome.call("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: folder }));
    const before = await probesAt(site);
    await goes(at, "/home");
    await settles(async () => (await probesAt(site)) > before, "The check beside the window");
    await Bun.sleep(1_000);
    await evaluateIn(at, `void (location.href = "/download")`);
    await until(async () => existsSync(path.join(folder, "file.txt")));
    expect(readdirSync(folder)).toEqual(["file.txt"]);
  }, 120_000);

  test("leaves no Chrome when the person cancels during a check, also while the site has not answered yet", async () => {
    const seen = await behindFront(async (front) => {
      const { root, engine, windowOf } = await worldAt("noticed-cancel", frontOrigin, recipes);
      const attempt = await engine.start({ integration });
      const at = await windowOf(attempt);
      const [folder = ""] = foldersIn(root);
      const { rule, reachedBy, release } = withheldOnce((method, url) => method === "GET" && url.pathname === "/session");
      return front.during(rule, async () => {
        await goes(at, "/home");
        await reachedBy(engine.ends(attempt));
        const cancelled = stateOf(await engine.cancel(attempt));
        const ended = await until(async () => (await holdersIn(root, folder)) === 0);
        release();
        return { cancelled, ended, left: await settledIn(root) };
      });
    });
    expect(seen).toEqual({ cancelled: "cancelled", ended: true, left: nothing });
  }, 120_000);
});

describe("the Chrome of an account at a security check", () => {
  test("ends, so that a page that asks the site by itself asks no more, also after a repair that ends at the check, and a repair with a sign-in connects in a new Chrome", async () => {
    const seen = await behindFront(async (front) => {
      const { added, engine, watch, windowOf, closes, signsIn, call } = await worldAt("at-check", frontOrigin, checkedRecipes);
      const { account } = await added();
      let [asked, news] = [0, 0];
      const asking: Rule = { matches: (method, url) => method === "GET" && url.pathname === "/", answer: () => new Response(`<!doctype html><title>News</title><script>setInterval(() => fetch("/news"), 200)</script>`, { headers: { "content-type": "text/html" } }) };
      const told: Rule = { matches: (_, url) => ((asked += 1), url.pathname === "/news" && (news += 1) > 0), answer: () => new Response(null, { status: 204 }) };
      const silent = async () => {
        await settles(async () => allStopped(watch), "The end of Chrome");
        const before = asked;
        await Bun.sleep(2_000);
        return asked - before;
      };
      return front.during(asking, () =>
        front.during(told, async () => {
          const marked = await front.during(atCheck(() => settles(async () => news > 1, "A question of the page")), async () => {
            const answer = await call("whoami", account);
            const afterCall = await silent();
            const attempt = await engine.start({ account });
            const end = stateOf(await closes(attempt, await windowOf(attempt)));
            return { answer, afterCall, end, afterRepair: await silent() };
          });
          const chromes = watch.watched().length;
          const repaired = stateOf((await signsIn(await engine.start({ account }), "a")).end);
          return { marked, repaired, next: await call("whoami", account), started: watch.watched().length > chromes };
        }),
      );
    });
    expect(seen).toEqual({ marked: { answer: "AccountCheckpoint", afterCall: 0, end: "AccountCheckpoint", afterRepair: 0 }, repaired: "connected", next: expect.objectContaining({ result: { id: "a" } }), started: true });
  }, 240_000);

  test("stays while its sign-in window is open, where the person signs in after a call that met the check", async () => {
    const seen = await behindFront(async (front) => {
      const { added, engine, watch, windowOf, closes, call } = await worldAt("window-at-check", frontOrigin, checkedRecipes);
      const { account } = await added();
      await call("whoami", account);
      const reading = watch.watched().at(-1);
      const page = reading?.made[0];
      if (reading === undefined || page === undefined) throw new Error("No Chrome reads for the account.");
      await evaluateIn({ generation: reading, page }, `fetch("/session", { method: "DELETE" }).then(({ status }) => status)`);
      const attempt = await engine.start({ account });
      const at = await windowOf(attempt);
      const answer = await front.during(atCheck(), () => call("whoami", account));
      await Bun.sleep(1_000);
      const during = [stateOf(await engine.follow(attempt)), (await engine.list()).accounts.map(({ state }) => state)];
      await evaluateIn(at, signedInAs("a"));
      return { answer, during, end: stateOf(await closes(attempt, at)), next: await call("whoami", account) };
    });
    expect(seen).toEqual({ answer: "SessionUnavailable", during: ["waiting", ["active"]], end: "connected", next: expect.objectContaining({ result: { id: "a" } }) });
  }, 120_000);

  test("ends after a write that was being prepared when another call met the check: the write names the check and sends nothing, and the same write is sent once after a repair", async () => {
    const paused = pausedCalls();
    const seen = await behindFront(async (front) => {
      const { added, engine, watch, signsIn, call } = await worldAt("prepared-at-check", frontOrigin, checkedRecipes, { intercept: paused.intercept });
      const { account } = await added();
      const write = () => call("send_message", account, { conversation: "c-1", text: "hello" }, "i-1");
      const sent = () => front.requests().filter((request) => request.startsWith("POST ") && request.endsWith("/messages")).length;
      const preparing = paused.before((expression) => expression.includes('"method":"POST"') && expression.includes('"send":false'));
      const writing = write();
      await preparing.reachedBy(writing);
      const beside = await front.during(atCheck(), () => call("whoami", account));
      await Bun.sleep(1_000);
      preparing.release();
      const stopped = { answer: await writing, sent: sent() };
      await settles(async () => allStopped(watch), "The end of Chrome");
      const repaired = stateOf((await signsIn(await engine.start({ account }), "a")).end);
      return { beside, stopped, repaired, again: await write(), sent: sent() };
    });
    expect(seen).toEqual({ beside: "AccountCheckpoint", stopped: { answer: "AccountCheckpoint", sent: 0 }, repaired: "connected", again: expect.objectContaining({ result: { id: expect.any(String) } }), sent: 1 });
  }, 120_000);

  test.each(["the old Chrome ends", "a new one starts", "it asks the site"] as const)("does not run on after a repair that is cancelled while %s", async (step) => {
    const held = gate();
    let holding: "end" | "start" | undefined;
    const waits = (at: "end" | "start") => Effect.suspend(() => (holding === at ? held.wait : Effect.void));
    const seen = await behindFront(async (front) => {
      const { root, added, engine, watch, call } = await worldAt(`cancelled-${step.replaceAll(" ", "-")}`, frontOrigin, checkedRecipes, {
        around: (_, chrome) => Effect.as(Effect.andThen(Effect.addFinalizer(() => waits("end")), waits("start")), chrome),
      });
      const { account } = await added();
      await call("whoami", account);
      const [folder = ""] = foldersIn(root);
      if (step === "the old Chrome ends") holding = "end";
      const marked = await front.during(sentTo("/login"), () => call("whoami", account));
      if (step === "the old Chrome ends") await held.reached;
      else await settles(async () => allStopped(watch), "The end of Chrome");
      if (step === "a new one starts") holding = "start";
      const asked = heldOnce(asksSession);
      const starts = watch.watched().length;
      const cancelled = await front.during(asked.rule, async () => {
        const attempt = await engine.start({ account });
        if (step === "a new one starts") await held.reached;
        if (step === "it asks the site") await asked.reachedBy(engine.ends(attempt));
        await Bun.sleep(500);
        const reply = stateOf(await engine.cancel(attempt));
        await Bun.sleep(500);
        held.open();
        asked.release();
        await Bun.sleep(3_000);
        return reply;
      });
      const gone = await until(async () => allStopped(watch) && (await holdersIn(root, folder)) === 0);
      return { marked, cancelled, gone, started: watch.watched().length - starts, listed: (await engine.list()).accounts.map(({ state }) => state) };
    });
    expect(seen).toEqual({ marked: "SignedOut", cancelled: "cancelled", gone: true, started: step === "the old Chrome ends" ? 0 : 1, listed: ["signedOut"] });
  }, 120_000);

  test("does not start again for a call that was fetching it when another call met the check", async () => {
    const held = versionHeld(1, "before");
    const seen = await behindFront(async (front) => {
      const { added, watch, call } = await worldAt("fetched-at-check", frontOrigin, checkedRecipes, { intercept: held.intercept });
      const { account } = await added();
      await call("whoami", account);
      const starts = watch.watched().length;
      held.arm();
      const fetching = call("whoami", account);
      await held.reached;
      const beside = await front.during(atCheck(), () => call("whoami", account));
      await settles(async () => allStopped(watch), "The end of Chrome");
      held.open();
      const answer = await fetching;
      await Bun.sleep(3_000);
      return { beside, answer, started: watch.watched().length - starts, gone: await until(async () => allStopped(watch)) };
    });
    expect(seen).toEqual({ beside: "AccountCheckpoint", answer: "AccountCheckpoint", started: 0, gone: true });
  }, 120_000);

});
