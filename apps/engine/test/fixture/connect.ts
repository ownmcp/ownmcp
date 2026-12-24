import { afterEach, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import path from "node:path";
import { Effect, Layer, Logger, ManagedRuntime } from "effect";
import { FixtureSite, fixedPorts, layerWith } from "../../../../fixtures/site/site.ts";
import type { AccountId } from "../../../../fixtures/site/state.ts";
import { holdersOf, processTable } from "../../../../packages/browser/processes.ts";
import { accountLayout } from "../../../../packages/browser/profile.ts";
import { chromeBrowser, type ConnectEngine, connectEngineAt, type ConnectOptions } from "../connect-engine.ts";
import { siteRecipeWith } from "../edited-recipe.ts";
import { scratch } from "../harness.ts";
import { actionOver, callAction, integration, testEndpoint, watching } from "../platform-engine.ts";
import { answerOf, gate, until } from "../registered-accounts.ts";
import type { Instrument } from "../../src/lease.ts";
import { foldersIn, inFenceFile, keysIn, storesIn } from "../saved-accounts.ts";
import { behindFront, type Front, heldOnce, pausedCalls } from "./harness.ts";
import { closeByPerson, evaluateIn, settles, signedInAs } from "./person.ts";

const closers: Array<() => Promise<unknown>> = [];

afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
});

const siteRunning = async () => {
  const runtime = ManagedRuntime.make(Layer.merge(layerWith({ ports: fixedPorts }), Logger.layer([])));
  closers.push(() => runtime.dispose());
  return runtime.runPromise(FixtureSite);
};

type Beside = { readonly intercept?: Parameters<typeof watching>[0]; readonly around?: Instrument };

const worldAt = async (label: string, origin: string, recipes?: ConnectOptions["recipes"], { intercept, around = (_, chrome) => Effect.succeed(chrome) }: Beside = {}) => {
  const root = scratch(`connect-chrome-${label}`);
  const watch = watching(intercept);
  const engine = await connectEngineAt(root, chromeBrowser(root, (account, chrome) => Effect.flatMap(around(account, chrome), (held) => watch.instrument(account, held))), { chromes: "installed", ...(recipes === undefined ? {} : { recipes }) });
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
    if (!("account" in end)) throw new Error(`The account did not connect: ${JSON.stringify(end)}.`);
    return { before, account: end.account };
  };
  return { root, watch, engine, windowOf, closes, signsIn, call, added };
};

const worldOf = async (label: string, recipes?: ConnectOptions["recipes"]) => {
  const site = await siteRunning();
  return { ...(await worldAt(label, site.origin, recipes)), site };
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

  test("repairs an account whose person is still signed in without a window", async () => {
    const { added, call, engine, watch } = await worldOf("no-window");
    const { account } = await added();
    await call("whoami", account);
    const starts = watch.watched().length;
    const ended = stateOf(await engine.ends(await engine.start({ account })));
    expect({ ended, starts: watch.watched().length - starts, answer: await call("whoami", account) }).toEqual({ ended: "connected", starts: 0, answer: expect.objectContaining({ result: { id: "a" } }) });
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
    rmSync(accountLayout(root, folder).root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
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
    rmSync(accountLayout(root, folder).root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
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
    const reads = process.platform === "darwin";
    expect(seen).toEqual({ answer: reads ? "AccountCheckpoint" : "SessionUnavailable", during: ["waiting", [reads ? "checkpoint" : "active"]], end: "connected", next: expect.objectContaining({ result: { id: "a" } }) });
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

  test.skipIf(process.platform !== "darwin")("starts again for a sign-in window when a call that met the login page ended it right before the window opened", async () => {
    const held = versionHeld(2, "after");
    const seen = await behindFront(async (front) => {
      const { added, engine, watch, windowOf, closes, call } = await worldAt("ended-before-window", frontOrigin, checkedRecipes, { intercept: held.intercept });
      const { account } = await added();
      await call("whoami", account);
      const reading = watch.watched().at(-1);
      const page = reading?.made[0];
      if (reading === undefined || page === undefined) throw new Error("No Chrome reads for the account.");
      await evaluateIn({ generation: reading, page }, `fetch("/session", { method: "DELETE" }).then(({ status }) => status)`);
      held.arm();
      const attempt = await engine.start({ account });
      await held.reached;
      const answer = await front.during(sentTo("/login"), () => call("whoami", account));
      await settles(async () => allStopped(watch), "The end of Chrome");
      const chromes = watch.watched().length;
      held.open();
      const at = await windowOf(attempt);
      await evaluateIn(at, signedInAs("a"));
      return { answer, end: stateOf(await closes(attempt, at)), started: watch.watched().length - chromes, next: await call("whoami", account) };
    });
    expect(seen).toEqual({ answer: "SignedOut", end: "connected", started: 1, next: expect.objectContaining({ result: { id: "a" } }) });
  }, 120_000);
});
