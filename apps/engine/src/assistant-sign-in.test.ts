import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { accountLayout } from "@ownmcp.dev/browser/profile";
import type { ConnectPhase } from "@ownmcp.dev/contracts/connect";
import type { Grant, Level } from "@ownmcp.dev/contracts/grant";
import { Effect } from "effect";
import { type ConnectEngine, connectedAs, connectEngineAt, type ConnectOptions, heldClock, stableChrome } from "../test/connect-engine.ts";
import { siteRecipeWith } from "../test/edited-recipe.ts";
import { scratch } from "../test/harness.ts";
import { callAction, fixtureRecipe, grantOver, integration, shifted } from "../test/platform-engine.ts";
import { type PageAnswer, probedBrowser } from "../test/probed-browser.ts";
import { changesOf, described } from "../test/recipe-changes.ts";
import { assistantAt, closeAll, decodeAttempts, gate, inRegistry, until } from "../test/registered-accounts.ts";
import { inFenceFile } from "../test/saved-accounts.ts";
import { entryOf, standInRegistry } from "../test/stand-in-registry.ts";
import { registryFile } from "./account-registry.ts";

const engines: Array<ConnectEngine> = [];

afterEach(async () => {
  await closeAll();
  for (const engine of engines.splice(0).reverse()) await engine.stop();
});

type Levels = { readonly [account: string]: Level } | "every account";

const grantOf = (levels: Levels): Grant => ({
  principal: { entry: "stdio", profile: "default" },
  selection: levels === "every account" ? { kind: "allAccounts", defaultLevel: "readWrite" } : { kind: "namedAccounts" },
  newTools: "level",
  known: [],
  entries: levels === "every account" ? [] : Object.entries(levels).map(([account, level]) => ({ kind: "account", account, integration, level, exceptions: [] })),
});

const start = Date.parse("2100-03-10T10:00:00.000Z");

const connect = "ownmcp_account_connect";

const withLoginPage = siteRecipeWith({ "auth.signedOut": [{ location: "/login" }] });

const loginPage: PageAnswer = { redirect: "/login" };

const worldOf = async (label: string, { root = scratch(`assistant-${label}`), recipe = fixtureRecipe, chosen = {}, ...options }: ConnectOptions & { readonly root?: string; readonly recipe?: typeof fixtureRecipe; readonly chosen?: { readonly [program: string]: string } } = {}) => {
  const profiles = path.join(root, "profiles.json");
  if (!existsSync(profiles)) writeFileSync(profiles, JSON.stringify({ profiles: ["default", "work"].map((id) => ({ id, desktopControl: true })), chosen }));
  const browser = probedBrowser(root, recipe);
  const { windows, signsIn, goes, closes } = browser.scripted;
  const time = shifted();
  const at = (seconds: number) => time.at(new Date(start + seconds * 1_000).toISOString());
  at(0);
  const engine = await connectEngineAt(root, browser, { clock: time.clock, recipes: new Map([[integration, recipe]]), ...options });
  engines.push(engine);
  const assistant = await assistantAt(engine.target);
  const { outcome } = assistant;
  const stateOf = async (account: string) => (await engine.list()).accounts.find(({ selector }) => selector === account)?.state;
  const asks = (request: Parameters<typeof outcome>[1]) => outcome(connect, request);
  const attemptOf = async (request: Parameters<typeof outcome>[1]) => {
    const attempt: unknown = Reflect.get(Object(await asks(request)), "attempt");
    if (typeof attempt !== "string") throw new Error(`The sign-in did not start: ${JSON.stringify(await asks(request))}.`);
    return attempt;
  };
  const ends = async (attempt: string) => {
    let reply = await asks({ form: "follow", attempt });
    for (let state = phaseIn(reply); state !== undefined; state = phaseIn(reply)) reply = await asks({ form: "follow", attempt, state });
    return reply;
  };
  const during = async <A>(work: () => Promise<A>) => {
    const [requests, shown] = [browser.requests().length, windows.length];
    const value = await work();
    return { value, requests: browser.requests().length - requests, windows: windows.length - shown };
  };
  const opens = async (attempt: string) => void (await engine.waits(attempt));
  return {
    root,
    browser,
    engine,
    assistant,
    outcome,
    asks,
    attemptOf,
    ends,
    during,
    opens,
    at,
    signsIn,
    goes,
    closes,
    stateOf,
    allows: (levels: Levels, present: ReadonlyArray<string> = []) => grantOver(engine.target, grantOf(levels), present),
    signsOut: (account: string) => rmSync(accountLayout(root, String(inFenceFile(root, `SELECT folder FROM identity WHERE account = '${account}'`)[0]?.[0])).root, { recursive: true, force: true }),
  };
};

const phaseIn = (reply: unknown): ConnectPhase | undefined => {
  const state: unknown = Reflect.get(Object(reply), "state");
  return state === "opening" || state === "waiting" || state === "checking" ? state : undefined;
};

const withAnn = async (label: string, level: Level | undefined = "readWrite", options: Parameters<typeof worldOf>[1] = {}) => {
  const world = await worldOf(label, options);
  const account = await connectedAs(world.engine, world.browser.scripted, "ann");
  await world.allows(level === undefined ? {} : { [account]: level }, [account]);
  return { ...world, account };
};

const signedOutAnn = async (label: string, level?: Level, options?: Parameters<typeof worldOf>[1]) => {
  const world = await withAnn(label, level, options);
  world.signsOut(world.account);
  return { ...world, first: await world.outcome("whoami", { account: world.account }) };
};

const ann = { id: "ann" };

const quiet = { requests: 0, windows: 0 };

const closedWindow = (attempt: string) => ({ state: "cancelled", attempt, by: "window" });

describe("an assistant whose call finds the account signed out", () => {
  test("by the login page of the site starts the sign-in itself, the person signs in in the window, and the next call answers", async () => {
    const { account, browser, outcome, attemptOf, opens, signsIn, goes, ends, stateOf } = await withAnn("login-page", "readWrite", { recipe: withLoginPage });
    browser.script.probe = Effect.succeed(loginPage);
    const first = await outcome("whoami", { account });
    const marked = await stateOf(account);
    const attempt = await attemptOf({ account });
    await opens(attempt);
    browser.script.probe = undefined;
    signsIn("ann");
    goes("/home");
    expect({ first, marked, end: await ends(attempt), next: await outcome("whoami", { account }) }).toEqual({ first: "SignedOut", marked: "signedOut", end: { state: "connected", attempt, account }, next: ann });
  });

  test("by the first 401 does the same, although the account has no mark yet", async () => {
    const { account, first, outcome, attemptOf, opens, signsIn, goes, ends, stateOf } = await signedOutAnn("first-401");
    const marked = await stateOf(account);
    const attempt = await attemptOf({ account });
    await opens(attempt);
    signsIn("ann");
    goes("/home");
    expect({ first, marked, end: await ends(attempt), next: await outcome("whoami", { account }) }).toEqual({ first: "SignedOut", marked: "active", end: { state: "connected", attempt, account }, next: ann });
  });

  test("and repeats its start with the attempt that it chose gets the same sign-in, and no second window", async () => {
    const { account, asks, during, opens } = await signedOutAnn("own-attempt");
    const attempt = Bun.randomUUIDv7("hex", start);
    const first = await asks({ account, attempt });
    await opens(attempt);
    const again = await during(() => asks({ account, attempt }));
    const other = await during(() => asks({ account, attempt: Bun.randomUUIDv7("hex", start) }));
    expect({ first, again, other }).toMatchObject({ first: { state: "opening", attempt }, again: { value: { state: "waiting", attempt }, windows: 0 }, other: { value: "AttemptActive", windows: 0 } });
  });

  test("and answers again without a sign-in in between gets no new sign-in", async () => {
    const { account, first, outcome, asks, during, browser } = await signedOutAnn("good-again");
    browser.script.probe = Effect.succeed({ status: 200, body: JSON.stringify({ account: { id: "ann" } }) });
    const good = await outcome("whoami", { account });
    browser.script.probe = undefined;
    expect({ first, good: typeof good === "string", refused: await during(() => asks({ account })) }).toEqual({ first: "SignedOut", good: false, refused: { value: "InputInvalid", ...quiet } });
  });

  test("sends one question per origin before the window and three in it while nobody acts, however often it starts again in ten minutes", async () => {
    const { clock, pass } = heldClock();
    const { account, browser, attemptOf, opens, goes } = await signedOutAnn("nobody-acts", "readWrite", { clock });
    const before = browser.requests().length;
    const attempt = await attemptOf({ account });
    await opens(attempt);
    const looked = browser.requests().slice(before);
    goes("/news");
    const inWindow = () => browser.requests().slice(before + looked.length);
    const attempts = new Set([attempt]);
    for (let minute = 0; minute < 10; minute++) {
      attempts.add(await attemptOf({ account }));
      await pass(60);
      await until(async () => inWindow().length >= Math.min(minute + 1, 3));
    }
    await Bun.sleep(6_000);
    expect({ looked: looked.length === new Set(looked).size && looked.length, inWindow: inWindow(), attempts: attempts.size }).toEqual({ looked: fixtureRecipe.origins.size, inWindow: Array(3).fill("GET /session"), attempts: 1 });
  }, 60_000);
});

describe("an assistant without the right to an account", () => {
  test.each([["with a grant to read alone", "read"], ["without a grant", undefined]] as const)("%s gets the same GrantDenied as for an absent account, with no window and no request", async (_, level) => {
    const { account, asks, during } = await signedOutAnn("no-grant", level ?? "none");
    expect(await during(async () => [await asks({ account }), await asks({ account: "absent" })])).toEqual({ value: ["GrantDenied", "GrantDenied"], ...quiet });
  });

  test("and without desktop control has no account connect, and a call by name opens no window", async () => {
    const { account, engine, asks, during, assistant } = await signedOutAnn("no-group");
    await callAction(engine.target, "client group", { id: "default", desktopControl: false });
    const seen = await during(async () => [await asks({ account }), await asks({ integration })]);
    expect({ seen, listed: (await assistant.listed()).includes(connect) }).toEqual({ seen: { value: [-32602, -32602], ...quiet }, listed: false });
  });

  test("learns with GrantDenied that a site with a connected account it cannot see takes no sign-in, and sees the limit once the user allows the account", async () => {
    const { account, asks, during, allows } = await withAnn("unseen", "none");
    const unseen = await during(() => asks({ integration }));
    await allows({ [account]: "read" });
    expect({ unseen, seen: await during(() => asks({ integration })) }).toEqual({ unseen: { value: "GrantDenied", ...quiet }, seen: { value: "AccountLimitReached", ...quiet } });
  });

  test("gets GrantDenied while the user repairs such an account and for ten minutes after a closed window, and a sign-in then", async () => {
    const { account, engine, asks, during, signsOut, opens, closes, at } = await withAnn("unseen-repair", "none");
    await callAction(engine.target, "account disconnect", { account });
    signsOut(account);
    const attempt = await engine.start({ account });
    await opens(attempt);
    const running = await during(() => asks({ integration }));
    closes();
    await engine.ends(attempt);
    at(540);
    const held = await during(() => asks({ integration }));
    at(660);
    expect({ running, held, later: phaseIn(await asks({ integration })) }).toEqual({ running: { value: "GrantDenied", ...quiet }, held: { value: "GrantDenied", ...quiet }, later: "opening" });
  });
});

describe("a start of an assistant whose right ends while OwnMCP looks for Chrome", () => {
  const looksAt = async (label: string) => {
    const looking = gate();
    let look: Effect.Effect<void> = Effect.void;
    const chromes = Effect.as(Effect.suspend(() => look), [stableChrome]);
    const world = await signedOutAnn(label, "readWrite", { chromes, chosen: { "claude-code": "default" } });
    const before = world.browser.scripted.windows.length;
    look = looking.wait;
    const asked = world.asks({ account: world.account });
    await looking.reached;
    return {
      ...world,
      answered: async () => {
        look = Effect.void;
        looking.open();
        return { answer: await asked, windows: world.browser.scripted.windows.length - before };
      },
    };
  };

  const denied = { answer: "GrantDenied", windows: 0 };

  test("with desktop control gets GrantDenied and opens no window", async () => {
    const { engine, answered } = await looksAt("look-group");
    await callAction(engine.target, "client group", { id: "default", desktopControl: false });
    expect(await answered()).toEqual(denied);
  });

  test("with the grant gets GrantDenied and opens no window", async () => {
    const { account, allows, answered } = await looksAt("look-grant");
    await allows({}, [account]);
    expect(await answered()).toEqual(denied);
  });

  test("with client undo gets GrantDenied and opens no window", async () => {
    const { engine, answered } = await looksAt("look-undo");
    const undone = callAction(engine.target, "client undo", { client: "claude-code" });
    await until(async () => JSON.stringify(await callAction(engine.target, "client list", {})).includes('"disconnected":true'));
    const seen = await answered();
    await undone;
    expect(seen).toEqual(denied);
  });
});

describe("the attempt of an assistant", () => {
  test("belongs to the person: present and cancel get GrantDenied, and the window stays as it is", async () => {
    const { asks, attemptOf, opens, browser } = await worldOf("person-owns");
    const attempt = await attemptOf({ integration });
    await opens(attempt);
    const answers = [await asks({ form: "present", attempt }), await asks({ form: "cancel", attempt })];
    expect({ answers, raised: browser.scripted.windows[0]?.raised, open: browser.scripted.openWindows(), state: phaseIn(await asks({ form: "follow", attempt })) }).toEqual({ answers: ["GrantDenied", "GrantDenied"], raised: 0, open: 1, state: "waiting" });
  });

  test("can be followed by the assistants that started or joined it alone, and by nobody else than an unknown one", async () => {
    const { engine, asks, during, opens } = await worldOf("follow");
    const work = await assistantAt(engine.target, "work");
    const attempt = await engine.start({ integration });
    await opens(attempt);
    const follow = { form: "follow", attempt };
    const before = [await asks(follow), await asks({ form: "follow", attempt: Bun.randomUUIDv7() })];
    const joined = await during(() => asks({ integration }));
    const waiting = { state: "waiting", attempt, finish: "automatic" };
    expect({ before, joined, after: await asks(follow), other: await work.outcome(connect, follow) }).toEqual({ before: ["ReceiptUnavailable", "ReceiptUnavailable"], joined: { value: waiting, ...quiet }, after: waiting, other: "ReceiptUnavailable" });
  });

  test.each(["the grant", "desktop control"] as const)("answers a follow that waits with ReceiptUnavailable once the user withdrew %s", async (right) => {
    const { account, engine, asks, attemptOf, opens, allows, signsIn, goes } = await signedOutAnn("withdrawn");
    const attempt = await attemptOf({ account });
    await opens(attempt);
    const following = asks({ form: "follow", attempt, state: "waiting" });
    await Bun.sleep(300);
    if (right === "the grant") await allows({}, [account]);
    else await callAction(engine.target, "client group", { id: "default", desktopControl: false });
    const early = right === "the grant" ? undefined : await Promise.race([following, Bun.sleep(5_000).then(() => "no answer")]);
    signsIn("ann");
    goes("/home");
    expect({ followed: early ?? (await following), end: await engine.ends(attempt) }).toEqual({ followed: "ReceiptUnavailable", end: { state: "connected", attempt, account } });
  });

  test("answers a follow that waits at once when the engine stops, with the state it has", async () => {
    const { engine, asks, attemptOf, opens } = await worldOf("stop");
    const attempt = await attemptOf({ integration });
    await opens(attempt);
    const following = asks({ form: "follow", attempt, state: "waiting" });
    await Bun.sleep(300);
    const stopped = engine.stop();
    const followed = await Promise.race([following, Bun.sleep(3_000).then(() => "no answer")]);
    await stopped;
    expect({ followed, late: engine.logs.filter((line) => line.includes("writes still running")) }).toEqual({ followed: { state: "waiting", attempt, finish: "automatic" }, late: [] });
  });

  test("tells the assistant that follows it with a token that the call runs, with the token and a number alone, and then the state", async () => {
    const { clock, due, pass } = heldClock();
    const { assistant, attemptOf, opens } = await worldOf("progress", { clock });
    const attempt = await attemptOf({ integration });
    await opens(attempt);
    const asleep = due(25);
    const following = assistant.request("tools/call", { name: connect, arguments: { form: "follow", attempt, state: "waiting" }, _meta: { progressToken: 7 } });
    await until(async () => due(25) === asleep + 2);
    await pass(16);
    const told = await until(async () => assistant.told("notifications/progress").length > 0);
    await pass(10);
    const { result } = await following;
    expect({ told, state: phaseIn(result?.["structuredContent"]), progress: assistant.told("notifications/progress").map(({ params }) => params) }).toEqual({ told: true, state: "waiting", progress: [{ progressToken: 7, progress: 1 }] });
  });

  test("holds up no client undo while the assistant follows it, and the window stays open for the person", async () => {
    const { engine, browser, asks, attemptOf, opens } = await worldOf("undo", { chosen: { "claude-code": "default" } });
    const attempt = await attemptOf({ integration });
    await opens(attempt);
    void asks({ form: "follow", attempt, state: "waiting" }).catch(() => undefined);
    await Bun.sleep(300);
    const undone = await Promise.race([callAction(engine.target, "client undo", { client: "claude-code" }).then(() => "undone"), Bun.sleep(5_000).then(() => "too late")]);
    expect({ undone, open: browser.scripted.openWindows(), state: phaseIn(await engine.follow(attempt)) }).toEqual({ undone: "undone", open: 1, state: "waiting" });
  });

  test("names the account it connected only to an assistant that may see it, and always to the person", async () => {
    const seen = [];
    for (const levels of [{}, "every account"] as const) {
      const { engine, allows, attemptOf, opens, signsIn, closes, ends } = await worldOf("names");
      await allows(levels);
      const attempt = await attemptOf({ integration });
      await opens(attempt);
      signsIn("ann");
      closes();
      const end = await ends(attempt);
      const [account] = (await engine.list()).accounts.map(({ selector }) => selector);
      seen.push({ assistant: Reflect.get(Object(end), "account") === account, named: Object.keys(Object(end)).toSorted(), person: "account" in (await engine.follow(attempt)) });
    }
    expect(seen).toEqual([
      { assistant: false, named: ["attempt", "state"], person: true },
      { assistant: true, named: ["account", "attempt", "state"], person: true },
    ]);
  });

  test("that brings a disconnected account back gets neither its name nor a right to it", async () => {
    const { account, engine, allows, attemptOf, opens, signsIn, closes, ends, outcome, stateOf } = await withAnn("back");
    await allows({}, [account]);
    const access = () => callAction(engine.target, "client access", { principal: { entry: "stdio", profile: "default" } });
    await callAction(engine.target, "account disconnect", { account });
    const before = { access: await access(), call: await outcome("whoami", { account }) };
    const attempt = await attemptOf({ integration });
    await opens(attempt);
    signsIn("ann");
    closes();
    const end = await ends(attempt);
    expect({ end, state: await stateOf(account), access: await access(), call: await outcome("whoami", { account }) }).toEqual({ end: { state: "connected", attempt }, state: "active", ...before });
  });
});

describe("a sign-in of an assistant that ends on a full disk, at an account that the assistant may not see", () => {
  const full = async (label: string) => {
    let filled: string | undefined;
    const executed = (file: string, statement: string) => {
      if (filled === undefined || !file.includes(filled) || !statement.startsWith("CREATE TABLE ownmcp_store")) return;
      throw Object.assign(new Error("database or disk is full"), { code: 13, osErrno: 28 });
    };
    const world = await withAnn(label, "none", { fixture: { executed } });
    const { account, engine, assistant, attemptOf, opens, signsIn, closes } = world;
    await callAction(engine.target, "account disconnect", { account });
    await callAction(engine.target, "account delete-data", { account, classes: ["mirror"] });
    const attempt = await attemptOf({ integration });
    await opens(attempt);
    filled = account;
    signsIn("ann");
    closes();
    await engine.ends(attempt);
    const reads = async (request: Parameters<typeof assistant.called>[1]) => {
      const text = JSON.stringify((await assistant.called(connect, request)).result);
      return { says: text.includes("the mirror of an account"), names: text.includes(account) };
    };
    return { ...world, attempt, reads };
  };

  test("answers follow without its name, and the person with it", async () => {
    const { account, engine, attempt, reads } = await full("full-follow");
    expect({ assistant: await reads({ form: "follow", attempt }), person: engine.replies.at(-1)?.includes(`the mirror of account ${account}`) }).toEqual({ assistant: { says: true, names: false }, person: true });
  });

  test("answers each start that it holds without its name", async () => {
    const { reads } = await full("full-held");
    expect([await reads({ integration }), await reads({ integration })]).toEqual([{ says: true, names: false }, { says: true, names: false }]);
  });

  test("stands for the person in the record of the device, with the assistant, the site and the error", async () => {
    const { engine, asks } = await full("full-recorded");
    await asks({ integration });
    const { attempts } = decodeAttempts(await callAction(engine.target, "activity device", {}));
    const [latest] = attempts.filter(({ action }) => action === "account connect");
    expect(latest).toEqual(expect.objectContaining({ by: { kind: "assistant", profile: "default" }, target: { integration }, outcome: { kind: "failed", error: "StorageFull" } }));
  });
});

describe("a sign-in that ended without a connection", () => {
  const ways = {
    "a cancel in the app": { end: async ({ engine }: World, attempt: string) => engine.cancel(attempt), result: (attempt: string) => ({ state: "cancelled", attempt, by: "caller" }) },
    "a closed window": { end: async ({ engine, closes }: World, attempt: string) => (closes(), engine.ends(attempt)), result: closedWindow },
    "a failed check": {
      end: async ({ engine, browser, closes }: World, attempt: string) => {
        browser.script.probe = Effect.succeed({ status: 500 });
        closes();
        await engine.ends(attempt);
        browser.script.probe = undefined;
      },
      result: () => "UpstreamChanged",
    },
  } as const;

  type World = Awaited<ReturnType<typeof worldOf>>;

  const names = ["a cancel in the app", "a closed window", "a failed check"] as const;

  test.each(names.flatMap((way) => (["of a new account", "of a repair"] as const).map((kind) => [way, kind] as const)))("by %s, %s, is the answer to every start of an assistant for ten minutes, with no window and no request, and then a start opens one", async (way, kind) => {
    const { target, world } = await (async () => {
      if (kind === "of a new account") return { target: { integration }, world: await worldOf("held") };
      const { account, ...world } = await signedOutAnn("held");
      return { target: { account }, world };
    })();
    const { attemptOf, asks, during, opens, at } = world;
    const attempt = await attemptOf(target);
    await opens(attempt);
    await ways[way].end(world, attempt);
    const held = await during(async () => {
      const at0 = await asks(target);
      at(540);
      return [at0, await asks(target), await asks({ form: "follow", attempt })];
    });
    at(660);
    const later = await asks(target);
    expect({ held, later: phaseIn(later), same: Reflect.get(Object(later), "attempt") === attempt }).toEqual({ held: { value: [0, 1, 2].map(() => ways[way].result(attempt)), ...quiet }, later: "opening", same: false });
  });

  test("holds no start of the person, whose result is then the one that counts", async () => {
    const { account, engine, outcome, asks, attemptOf, opens, closes, signsIn, signsOut } = await signedOutAnn("person-between");
    const first = await attemptOf({ account });
    await opens(first);
    closes();
    await engine.ends(first);
    const held = await asks({ account });
    const second = await engine.start({ account });
    await opens(second);
    signsIn("ann");
    closes();
    const connected = await engine.ends(second);
    signsOut(account);
    const signedOut = await outcome("whoami", { account });
    expect({ held, connected, signedOut, next: phaseIn(await asks({ account })) }).toEqual({ held: closedWindow(first), connected: { state: "connected", attempt: second, account }, signedOut: "SignedOut", next: "opening" });
  });

  test("by a cancel in the app before its window is prepared is the answer to an assistant for ten minutes too", async () => {
    const { account, engine, browser, asks, during, opens, at } = await signedOutAnn("cancel-early");
    const closing = gate();
    const before = await engine.start({ account });
    await opens(before);
    browser.scripted.script.closing = closing;
    await engine.cancel(before);
    const early = await during(async () => {
      const attempt = await engine.start({ account });
      await engine.cancel(attempt);
      closing.open();
      await until(async () => browser.scripted.openWindows() === 0);
      const held = await asks({ account });
      at(540);
      return { attempt, held: [held, await asks({ account })] };
    });
    at(660);
    const { attempt } = early.value;
    const cancelled = { state: "cancelled", attempt, by: "caller" };
    expect({ early, later: phaseIn(await asks({ account })) }).toEqual({ early: { value: { attempt, held: [cancelled, cancelled] }, ...quiet }, later: "opening" });
  });

  test("because the keychain was locked before the window holds nothing: the next start works at once", async () => {
    let locked = true;
    const { asks, attemptOf, ends, during } = await worldOf("locked", { fixture: { unavailable: () => locked, cause: "ItemLocked" } });
    const first = await during(async () => ends(await attemptOf({ integration })));
    locked = false;
    expect({ first, next: phaseIn(await asks({ integration })) }).toEqual({ first: { value: "StoreLocked", ...quiet }, next: "opening" });
  });

  test("because the assistant itself disconnected the account holds a new sign-in at the site for ten minutes", async () => {
    const { account, outcome, asks, attemptOf, opens, ends, during, at } = await signedOutAnn("own-disconnect");
    const attempt = await attemptOf({ account });
    await opens(attempt);
    await outcome("ownmcp_account_disconnect", { account });
    const end = await ends(attempt);
    const cancelled = { state: "cancelled", attempt, by: "engine" };
    const held = await during(async () => [await asks({ account }), await asks({ integration })]);
    at(660);
    expect({ end, held, later: phaseIn(await asks({ integration })) }).toEqual({ end: cancelled, held: { value: [cancelled, cancelled], ...quiet }, later: "opening" });
  });

  test("because the user disconnected the account holds nothing, also after a disconnect by the assistant that failed", async () => {
    const { root, account, engine, outcome, asks, attemptOf, opens, ends } = await signedOutAnn("failed-disconnect");
    const attempt = await attemptOf({ account });
    await opens(attempt);
    const registry = new Database(registryFile(root));
    registry.exec("CREATE TRIGGER full BEFORE UPDATE ON account BEGIN SELECT RAISE(ABORT, 'no space'); END");
    const failed = await outcome("ownmcp_account_disconnect", { account });
    const during = phaseIn(await asks({ form: "follow", attempt }));
    registry.exec("DROP TRIGGER full");
    registry.close();
    await callAction(engine.target, "account disconnect", { account });
    expect({ failed: typeof failed, during, end: await ends(attempt), next: phaseIn(await asks({ integration })) }).toEqual({ failed: "string", during: "waiting", end: { state: "cancelled", attempt, by: "engine" }, next: "opening" });
  });

  test("because the user disconnected the account holds nothing, also when a disconnect by the assistant fails after it", async () => {
    const { root, account, engine, browser, outcome, asks, attemptOf, opens, ends } = await signedOutAnn("late-disconnect");
    const attempt = await attemptOf({ account });
    await opens(attempt);
    const retiring = gate();
    browser.scripted.script.retiring = retiring;
    const byUser = callAction(engine.target, "account disconnect", { account });
    await retiring.reached;
    const byAssistant = outcome("ownmcp_account_disconnect", { account });
    await Bun.sleep(300);
    const registry = new Database(registryFile(root));
    registry.exec("ALTER TABLE account RENAME TO away");
    retiring.open();
    await byUser;
    const failed = await byAssistant;
    registry.exec("ALTER TABLE away RENAME TO account");
    registry.close();
    expect({ failed: typeof failed, end: await ends(attempt), next: phaseIn(await asks({ integration })) }).toEqual({ failed: "string", end: { state: "cancelled", attempt, by: "engine" }, next: "opening" });
  });

  test("because Chrome was missing at the window holds nothing: the next start works at once", async () => {
    const { browser, asks, attemptOf, ends } = await worldOf("no-chrome");
    browser.scripted.script.chromeMissing = true;
    const end = await ends(await attemptOf({ integration }));
    browser.scripted.script.chromeMissing = false;
    expect({ end, next: phaseIn(await asks({ integration })) }).toEqual({ end: "BrowserMissing", next: "opening" });
  });

  test("because the user disconnected the account holds nothing: a new sign-in at the site starts at once", async () => {
    const { account, engine, asks, attemptOf, opens, ends } = await signedOutAnn("user-disconnect");
    const attempt = await attemptOf({ account });
    await opens(attempt);
    await callAction(engine.target, "account disconnect", { account });
    expect({ end: await ends(attempt), next: phaseIn(await asks({ integration })) }).toEqual({ end: { state: "cancelled", attempt, by: "engine" }, next: "opening" });
  });
});

describe("a start of an assistant while the recipe of the site changes", () => {
  test("waits for the end of the change and then opens a window, and without the grant gets GrantDenied at once", async () => {
    const { follow, replace } = changesOf();
    const { account, asks, allows, opens } = await signedOutAnn("replaced", "readWrite", { follow });
    const storing = gate();
    const replacing = replace(described("Reads one conversation, repaired."), storing.wait);
    await storing.reached;
    const soon = <A>(answer: Promise<A>) => Promise.race([answer, Bun.sleep(1_000).then(() => "too late" as const)]);
    await allows({}, [account]);
    const denied = await soon(asks({ account }));
    await allows({ [account]: "readWrite" }, [account]);
    const starting = asks({ account });
    const early = await soon(starting);
    storing.open();
    await replacing;
    const reply = Object(await starting);
    await opens(String(reply.attempt));
    expect({ denied, early, later: reply.state }).toEqual({ denied: "GrantDenied", early: "too late", later: "opening" });
  });

  test("opens no window without a recipe, and a new one at once when the recipe is back, although its last sign-in ended with RecipeRemoved", async () => {
    const { clock } = shifted();
    const { follow, replace, withdraw } = changesOf(clock);
    const { asks, attemptOf, during, ends, opens } = await worldOf("withdrawn", { clock, follow });
    const attempt = await attemptOf({ integration });
    await opens(attempt);
    await withdraw(fixtureRecipe);
    const ended = await ends(attempt);
    const without = await during(() => asks({ integration }));
    await replace(fixtureRecipe);
    const again = await during(async () => {
      const next = await attemptOf({ integration });
      await opens(next);
      return next !== attempt;
    });
    expect({ ended, without, again }).toEqual({ ended: "RecipeRemoved", without: { value: "RecipeRemoved", ...quiet }, again: { value: true, requests: 0, windows: 1 } });
  });
});

describe("a start of an assistant at a site whose recipe is not on the device", () => {
  const minutes = 60;

  const checksOf = (label: string) => {
    const registry = standInRegistry(scratch(`assistant-files-${label}`));
    let held: ReturnType<typeof gate> | undefined;
    const shell = { ...registry.shell, refreshRegistry: Effect.suspend(() => Effect.andThen(held?.wait ?? Effect.void, registry.shell.refreshRegistry)) };
    const holds = () => {
      const check = gate();
      held = check;
      return { reached: check.reached, open: () => (held = undefined, check.open()) };
    };
    return { ...registry, shell, holds };
  };

  const withoutRecipe = async (label: string, chosen: { readonly [program: string]: string } = {}) => {
    const { root, account, engine: first, signsOut } = await withAnn(`${label}-first`, "readWrite", { chosen });
    await first.stop();
    signsOut(account);
    await inRegistry(root, (held) => held.apply(account, { _tag: "CheckpointSeen", connection: 1 }));
    const checks = checksOf(label);
    const world = await worldOf(label, { root, shell: checks.shell });
    await callAction(world.engine.target, "integration refresh", {});
    return { ...world, account, checks };
  };

  test("opens a window in the start that brings the recipe, although the one before it failed", async () => {
    const checks = checksOf("brings");
    const { asks, attemptOf, opens, at, during } = await worldOf("brings", { shell: checks.shell });
    const failed = await during(() => asks({ integration }));
    checks.publish([entryOf("1.0.0")]);
    at(20 * minutes);
    const next = await during(async () => opens(await attemptOf({ integration })));
    expect({ failed, next }).toEqual({ failed: { value: "IntegrationUnavailable", ...quiet }, next: { value: undefined, requests: 0, windows: 1 } });
  }, 30_000);

  test("asks the registry with the right to the account alone, and repairs the account once a call under the new recipe finds it signed out", async () => {
    const { account, checks, outcome, asks, attemptOf, allows, opens, at, during } = await withoutRecipe("asks");
    await allows({}, [account]);
    at(20 * minutes);
    const before = checks.asked();
    const denied = [await asks({ account }), await asks({ integration })];
    const without = checks.asked() - before;
    await allows({ [account]: "readWrite" }, [account]);
    checks.publish([entryOf("1.0.0")]);
    const loaded = await during(() => asks({ account }));
    const asked = checks.asked() - before;
    const call = await outcome("whoami", { account });
    const { windows } = await during(async () => opens(await attemptOf({ account })));
    expect({ denied, without, loaded, asked, call, windows }).toEqual({ denied: ["GrantDenied", "GrantDenied"], without: 0, loaded: { value: "InputInvalid", ...quiet }, asked: 1, call: "SignedOut", windows: 1 });
  }, 30_000);

  test("joins the check that runs, and causes no other one within 15 minutes of it, however often it starts and whatever site it names", async () => {
    const checks = checksOf("loop");
    const first = checks.holds();
    const { engine, asks, at } = await worldOf("loop", { shell: checks.shell });
    const starts = async (...sites: ReadonlyArray<string>) => new Set(await Promise.all(sites.map((site) => asks({ integration: site }))));
    const during = async (check: ReturnType<typeof checks.holds>, ...sites: ReadonlyArray<string>) => {
      const answers = starts(...sites);
      await check.reached;
      await Bun.sleep(500);
      check.open();
      return [...(await answers)];
    };
    const repeated = async (site: string) => {
      const answers = new Set<unknown>();
      for (let again = 0; again < 5; again += 1) for (const answer of await starts(site)) answers.add(answer);
      return [...answers];
    };
    const offline = { atStart: await during(first, integration, integration, "nowhere"), soon: await repeated(integration), asked: checks.asked() };
    at(16 * minutes);
    const later = { together: await during(checks.holds(), integration, "nowhere", "elsewhere"), soon: await repeated("nowhere"), asked: checks.asked() };
    checks.publish([entryOf("1.0.0")]);
    await callAction(engine.target, "integration refresh", {});
    const known = { soon: await repeated("nowhere"), asked: checks.asked() };
    at(40 * minutes);
    expect({ offline, later, known, last: await repeated("nowhere"), asked: checks.asked() }).toEqual({
      offline: { atStart: ["IntegrationUnavailable"], soon: ["IntegrationUnavailable"], asked: 1 },
      later: { together: ["IntegrationUnavailable"], soon: ["IntegrationUnavailable"], asked: 2 },
      known: { soon: ["InputInvalid"], asked: 3 },
      last: ["InputInvalid"],
      asked: 4,
    });
  }, 60_000);

  test.each(["brings the recipe", "fails"] as const)("gets GrantDenied and no window when its right ends during a check that %s", async (end) => {
    const { account, checks, asks, allows, at, during } = await withoutRecipe("right-ends");
    at(20 * minutes);
    const check = checks.holds();
    const answered = await during(async () => {
      const answer = asks({ account });
      await check.reached;
      await allows({}, [account]);
      if (end === "brings the recipe") checks.publish([entryOf("1.0.0")]);
      check.open();
      return answer;
    });
    expect(answered).toEqual({ value: "GrantDenied", ...quiet });
  }, 30_000);

  test.each([
    ["the engine stops", "IntegrationUnavailable", (engine: ConnectEngine) => engine.stop()],
    ["the user removes the assistant", "GrantDenied", (engine: ConnectEngine) => callAction(engine.target, "client undo", { client: "claude-code" })],
  ] as const)("answers at once when %s during a check", async (_, answer, leaves) => {
    const { account, checks, engine, asks, at } = await withoutRecipe("leaves", { "claude-code": "default" });
    at(20 * minutes);
    const check = checks.holds();
    const starting = asks({ account });
    await check.reached;
    await Bun.sleep(300);
    const left = leaves(engine);
    const answered = await Promise.race([starting, Bun.sleep(5_000).then(() => "too late")]);
    check.open();
    await left;
    expect(answered).toBe(answer);
  }, 30_000);
});

describe("an account that needs no sign-in of an assistant", () => {
  test("gets none while it is paused and while the site shows it as signed in, and the site gets no request", async () => {
    const { account, engine, assistant, asks, during } = await withAnn("not-needed");
    const signedIn = await during(async () => JSON.stringify((await assistant.called(connect, { account })).result));
    await callAction(engine.target, "account pause", { account });
    expect({ signedIn: { ...signedIn, value: signedIn.value.includes("The site shows this account as signed in, so a new sign-in changes nothing.") }, paused: await during(() => asks({ account })) }).toEqual({ signedIn: { value: true, ...quiet }, paused: { value: "AccountPaused", ...quiet } });
  });

  test("stays disconnected when the user disconnected it, also while its browser is still signed in", async () => {
    const { account, engine, assistant, during, stateOf } = await withAnn("stays-disconnected");
    await callAction(engine.target, "account disconnect", { account });
    const refused = await during(async () => JSON.stringify((await assistant.called(connect, { account })).result));
    expect({ refused: { ...refused, value: refused.value.includes("This account is disconnected. Ask the user to connect it in the OwnMCP app.") }, state: await stateOf(account) }).toEqual({ refused: { value: true, ...quiet }, state: "disconnected" });
  });
});
