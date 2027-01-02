import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { accountLayout } from "@ownmcp.dev/browser/profile";
import { accountConnect, accountList } from "@ownmcp.dev/actions/registry";
import type { AccountConnectRequest, ConnectPhase } from "@ownmcp.dev/contracts/connect";
import { LimitShown } from "@ownmcp.dev/contracts/settings";
import type { CompiledRecipe } from "@ownmcp.dev/format/document";
import { ready, unavailable } from "@ownmcp.dev/mirror/credential";
import { Context, Effect, Exit, Layer, Logger, Result, Schema, Scope } from "effect";
import { connected } from "../test/actions-client.ts";
import { layerNoPlatform } from "../test/admission-seams.ts";
import { type ConnectEngine, connectedAs, connectEngineAt, type ConnectOptions, enrolmentWith, heldClock, type Reply, scriptedBrowser, type ScriptedBrowser, stableChrome, standingClock } from "../test/connect-engine.ts";
import { siteRecipeWith } from "../test/edited-recipe.ts";
import { type Disk, onDisk } from "../test/full-disk.ts";
import { scratch } from "../test/harness.ts";
import { fileCredentials, keyFile } from "../test/mirror-start.ts";
import { changesOf } from "../test/recipe-changes.ts";
import { actionOver, callAction, fixtureRecipe, fixtureRecipes, integration, openIntegration, platformAt, seedAccounts, shifted, storeRows } from "../test/platform-engine.ts";
import { answerOf, assistantAt, closeAll, decodeAttempts, gate, grantedIn, inRegistry, until } from "../test/registered-accounts.ts";
import { foldersIn, inFenceFile, keysIn, signedInAs, storesIn } from "../test/saved-accounts.ts";
import { freshSelector } from "./account-registry.ts";
import { installationIn } from "./clients/installation.ts";
import { AccountTurns } from "./account-turns.ts";
import type { AccountRegistry } from "./accounts.ts";
import { layerActionsFor } from "./actions.ts";
import { Connects, type ConnectTarget, type Guest } from "./connect.ts";
import type { SignInReport } from "./dispatch.ts";
import { platformOf } from "./engine.ts";
import { mirrorLayout } from "./mirror-layout.ts";
import { actingAs, layerProfiles } from "./profiles.ts";
import { SavedAccounts } from "./saved-accounts.ts";

const decodeLimits = Schema.decodeUnknownSync(Schema.toType(LimitShown));

const engines: Array<ConnectEngine> = [];

const closers: Array<() => Promise<unknown>> = [];

afterEach(async () => {
  await closeAll();
  for (const close of closers.splice(0).reverse()) await close();
  for (const engine of engines.splice(0).reverse()) await engine.stop();
});

const startedOn = async (root: string, browser: ScriptedBrowser, options?: ConnectOptions) => {
  const engine = await connectEngineAt(root, browser, options);
  engines.push(engine);
  return engine;
};

const worldOf = async (label: string, options?: ConnectOptions) => {
  const root = scratch(`connect-${label}`);
  const browser = scriptedBrowser(root);
  return { root, browser, engine: await startedOn(root, browser, options) };
};

const withAnn = async (label: string, options?: ConnectOptions) => {
  const world = await worldOf(label, options);
  return { ...world, account: await connectedAs(world.engine, world.browser, "ann", "Work") };
};

const savedOf = async (root: string, account: string) => ({ row: await rowOf(root, account), identity: inFenceFile(root, "SELECT * FROM identity"), folders: foldersIn(root), signedIn: signedInAs(root, folderOf(root, account)) });

const twoDisconnected = async (label: string) => {
  const { root, engine, browser, account } = await withAnn(label);
  await callAction(engine.target, "account disconnect", { account });
  const other = await connectedAs(engine, browser, "bob");
  await callAction(engine.target, "account disconnect", { account: other });
  await engine.stop();
  for (const each of [account, other]) signedOut(root, each);
  return { root, browser, accounts: [account, other] as const };
};

const directly = async (root: string, browser: ScriptedBrowser) => {
  const scope = Scope.makeUnsafe();
  const context = await Effect.runPromise(Scope.provide(Layer.build(platformOf(platformAt(root).place, installationIn(root), enrolmentWith(browser, [stableChrome])).pipe(Layer.provide(Logger.layer([])))), scope));
  const connects = Context.get(context, Connects);
  let closing: Promise<void> | undefined;
  const close = () => (closing ??= Effect.runPromise(Scope.close(scope, Exit.void)));
  closers.push(close);
  return {
    close,
    connects,
    turns: Context.get(context, AccountTurns),
    saved: Context.get(context, SavedAccounts),
    start: async (target: ConnectTarget) => (await Effect.runPromise(connects.start(target))).attempt,
    follow: (attempt: string, known?: ConnectPhase) => Effect.runPromise(connects.follow(attempt, known)),
    ended: (account: string) => Effect.runPromise(connects.ended(account)),
    repairs: (account: string) => Effect.runPromise(connects.repairs(account)),
  };
};

const signedOut = (root: string, account: string) => rmSync(accountLayout(root, folderOf(root, account)).root, { recursive: true, force: true });

const folderOf = (root: string, account: string) => String(inFenceFile(root, `SELECT folder FROM identity WHERE account = '${account}'`)[0]?.[0]);

const known = (root: string) => inRegistry(root, (registry: AccountRegistry) => registry.known);

const rowOf = async (root: string, account: string) => (await known(root)).find((row) => row.account === account);

const leftIn = (root: string) => ({ folders: foldersIn(root), stores: storesIn(root), keys: keysIn(root), rows: ["candidate", "removal"].map((table) => inFenceFile(root, `SELECT count(*) FROM ${table}`)[0]?.[0]) });

const leaves = async (root: string, folders: ReadonlyArray<string>, account: string | undefined) => {
  const names = account === undefined ? [] : [account];
  const wanted = JSON.stringify({ folders, stores: names, keys: names, rows: [0, 0] });
  await until(async () => JSON.stringify(leftIn(root)) === wanted);
  return leftIn(root);
};

const within = async <A>(work: Promise<A>, turns: number) => {
  let isSettled = false;
  const late = async () => {
    for (let turn = 0; turn < turns && !isSettled; turn += 1) await Bun.sleep(1);
    return "too late" as const;
  };
  try {
    return await Promise.race([work, late()]);
  } finally {
    isSettled = true;
  }
};

const called = (engine: ConnectEngine, tool: string, account: string, input: Schema.JsonObject = {}, intentId?: string) => answerOf(actionOver(engine.target, "tool call", { tool, account, input, ...(intentId === undefined ? {} : { intentId }) }));

const lastReplyOf = ({ replies }: ConnectEngine): unknown => JSON.parse(replies.at(-1) ?? "null");

const stateOf = (reply: Reply) => ("state" in reply ? reply.state : reply.error);

describe("a person who adds an account", () => {
  test("signs in in a window on an empty device, and the first call, a write and a read that is stored are answered in the same engine run", async () => {
    const { engine, browser } = await worldOf("add");
    const first = await engine.send({ integration, label: "  Ann at work " });
    const attempt = "attempt" in first ? first.attempt : "";
    const waiting = await engine.waits(attempt);
    const listed = await engine.list();
    const raised = await engine.send({ form: "present", attempt });
    browser.signsIn("ann");
    browser.closes();
    const ended = await engine.ends(attempt);
    const account = "account" in ended ? ended.account : "";
    const answers = [await called(engine, "whoami", account), await called(engine, "send_message", account, { conversation: "c-1", text: "Hello" }, "i-1")];
    for (const _ of ["from the site", "from the store"]) await called(engine, "get_conversation", account, { id: "c-1" });
    const reads = browser.site.requests().filter((operation) => operation === "getConversation").length;
    expect({ first, waiting, listed, raised, raises: browser.windows[0]?.raised, ended, answers, reads }).toEqual({
      first: { state: "opening", attempt },
      waiting: { state: "waiting", attempt, finish: "automatic" },
      listed: { accounts: [], attempts: [{ attempt, integration, state: "waiting" }] },
      raised: { state: "waiting", attempt, finish: "automatic" },
      raises: 1,
      ended: { state: "connected", attempt, account },
      answers: [expect.objectContaining({ result: { id: "ann" } }), expect.objectContaining({ result: { id: "c-1-m2" } })],
      reads: 1,
    });
    expect(await engine.list()).toEqual({ accounts: [{ selector: account, label: "Ann at work", integration, executionPlacement: "device", state: "active", integrationInstalled: true }] });
  });

  test("without a usable Chrome and for an unknown site learns the reason, and no file of a store appears", async () => {
    const chromes = {
      absent: [],
      version: [{ ...stableChrome, version: () => "100.0.0.0" }],
      channel: [{ ...stableChrome, channel: "beta" as const }],
    };
    const seen: Record<string, unknown> = {};
    for (const [reason, installed] of Object.entries(chromes)) {
      const { root, engine } = await worldOf("no-chrome", { chromes: installed });
      seen[reason] = [await engine.send({ integration }), existsSync(path.dirname(mirrorLayout(root).fence)), foldersIn(root)];
    }
    const { root, engine } = await worldOf("no-site");
    const site = await engine.send({ integration: "nowhere" });
    expect({ seen, site, fence: existsSync(path.dirname(mirrorLayout(root).fence)) }).toEqual({
      seen: Object.fromEntries(Object.keys(chromes).map((reason) => [reason, [{ error: "BrowserMissing", reason }, false, []]])),
      site: { error: "InputInvalid", paths: ["/integration"] },
      fence: false,
    });
  });

  test("for a site without a sign-in gets the account at once without a window, reads with it, and gets the same one back after a disconnect and a new start of the engine", async () => {
    const { root, browser, engine } = await worldOf("open-site");
    const added = await engine.ends(await engine.start({ integration: openIntegration, label: "Radio" }));
    const account = "account" in added ? added.account : "";
    const read = await called(engine, "list_stations", account);
    const again = [await engine.send({ integration: openIntegration }), await engine.send({ account })];
    await callAction(engine.target, "account disconnect", { account });
    await engine.stop();
    const next = await startedOn(root, browser);
    const back = await next.ends(await next.start({ integration: openIntegration }));
    const reread = await called(next, "list_stations", account);
    expect({ state: "state" in added && added.state, read, again, back: "account" in back && back.account, reread, windows: browser.windows.length, listed: (await next.list()).accounts.map(({ selector, label, state }) => ({ selector, label, state })) }).toEqual({
      state: "connected",
      read: expect.objectContaining({ result: expect.anything() }),
      again: [{ error: "AccountLimitReached" }, { error: "InputInvalid", paths: ["/account"] }],
      back: account,
      reread: expect.objectContaining({ result: expect.anything() }),
      windows: 0,
      listed: [{ selector: account, label: "Radio", state: "active" }],
    });
  });

  test("for a site with a connected account learns the limit, and no file changes its place", async () => {
    const { root, engine, browser, account } = await withAnn("limit");
    await leaves(root, [account], account);
    const before = [leftIn(root), readdirSync(root).toSorted()];
    const windows = browser.windows.length;
    const refused = await engine.send({ integration });
    expect({ refused, after: [leftIn(root), readdirSync(root).toSorted()], windows: browser.windows.length - windows }).toEqual({ refused: { error: "AccountLimitReached" }, after: before, windows: 0 });
  });

  test("twice at once for one site gets one attempt and one window, and each start and cancel stands in the record of the device", async () => {
    const { engine, browser } = await worldOf("twice");
    const opening = gate();
    browser.script.opening = opening;
    const [one, two] = await Promise.all([engine.start({ integration }), engine.start({ integration, label: "Second" })]);
    opening.open();
    await engine.waits(one);
    const later = await engine.send({ integration });
    const windows = browser.windows.length;
    await engine.cancel(one);
    const { attempts } = decodeAttempts(await callAction(engine.target, "activity device", {}));
    expect({ same: one === two, later, windows, recorded: attempts.map(({ action, target, outcome }) => JSON.stringify([action, target, outcome])).toReversed() }).toEqual({
      same: true,
      later: { state: "waiting", attempt: one, finish: "automatic" },
      windows: 1,
      recorded: [
        ...["opening", "opening", "waiting"].map((state) => JSON.stringify(["account connect", { integration }, { kind: "returned", state }])),
        JSON.stringify(["account connect", { attempt: one }, { kind: "returned", state: "cancelled" }]),
      ],
    });
  });

  test("who is connected already by then learns the limit, and no folder, store, key or row of the attempt is left", async () => {
    const { root, engine, browser, account } = await withAnn("already");
    await callAction(engine.target, "account disconnect", { account });
    await engine.stop();
    const { start, follow, saved } = await directly(root, browser);
    const adding = await start({ integration });
    await until(async () => (await follow(adding)).state === "waiting");
    const back = await Effect.runPromise(saved.confirm(account, 2, "one"));
    browser.signsIn("ann");
    browser.closes();
    let refused: unknown;
    await until(async () => (refused = await follow(adding).then(({ state }) => state, (error: unknown) => error)) !== "checking");
    expect({ back: back._tag, refused, left: await leaves(root, [account], account) }).toEqual({ back: "Connected", refused: expect.objectContaining({ _tag: "AccountLimitReached" }), left: { folders: [account], stores: [account], keys: [account], rows: [0, 0] } });
  });

  test.each([["cannot see", false, "GrantDenied"], ["sees", true, "AccountLimitReached"]] as const)("while the account comes back answers an assistant that %s it (%s) with %s", async (_, sees, error) => {
    const { root, engine, browser, account } = await withAnn("already-assistant");
    await callAction(engine.target, "account disconnect", { account });
    await engine.stop();
    const { connects, follow, saved } = await directly(root, browser);
    const guest: Guest = { profile: "default", leaves: Effect.never, view: Effect.succeed({ sees: () => sees, manages: () => false }) };
    const { attempt } = await Effect.runPromise(connects.startFor(guest, { integration }));
    await until(async () => (await follow(attempt)).state === "waiting");
    await Effect.runPromise(saved.confirm(account, 2, "one"));
    browser.signsIn("ann");
    browser.closes();
    let answer: unknown;
    await until(async () => (answer = await Effect.runPromise(Effect.match(connects.followFor(guest, attempt), { onSuccess: ({ state }) => state, onFailure: ({ _tag }) => _tag }))) !== "checking");
    expect(answer).toBe(error);
  });

  test("again after a disconnect gets the account back with its first label, and its new sign-in", async () => {
    const { root, engine, browser, account } = await withAnn("return");
    await callAction(engine.target, "account disconnect", { account });
    const again = await connectedAs(engine, browser, "ann", "Another label");
    const folder = folderOf(root, account);
    expect({ again, moved: folder !== account, signedIn: signedInAs(root, folder), labels: (await engine.list()).accounts.map(({ label }) => label), left: await leaves(root, [folder], account) }).toEqual({
      again: account,
      moved: true,
      signedIn: "ann",
      labels: ["Work"],
      left: { folders: [folder], stores: [account], keys: [account], rows: [0, 0] },
    });
  });

  test("again after a deletion gets a new account with the used limits of the deleted one", async () => {
    const { engine, browser, account } = await withAnn("limits");
    const dayOf = async (selector: string) => {
      const day = decodeLimits(await callAction(engine.target, "limit show", { account: selector })).limits.find(({ key }) => key === "day");
      return { spent: day?.spent, reason: day?.spentReason };
    };
    await called(engine, "get_conversation", account, { id: "c-1" });
    const before = await dayOf(account);
    await callAction(engine.target, "account disconnect", { account });
    await callAction(engine.target, "account delete-data", { account, classes: ["mirror", "browser"] });
    const again = await connectedAs(engine, browser, "ann");
    expect({ fresh: again !== account, before, after: await dayOf(again) }).toEqual({ fresh: true, before: { spent: expect.any(Number), reason: undefined }, after: { spent: before.spent, reason: "deleted_account" } });
    expect(before.spent).toBeGreaterThan(0);
  });

  test("cancels while the window still opens and gets the answer before the window has closed, and no window appears later", async () => {
    const { root, engine, browser } = await worldOf("cancel-opening");
    const [opening, closing] = [gate(), gate()];
    browser.script.opening = opening;
    browser.script.closing = closing;
    const attempt = await engine.start({ integration });
    await opening.reached;
    const answer = await within(engine.cancel(attempt), 5_000);
    const held = browser.openWindows();
    closing.open();
    opening.open();
    const left = await leaves(root, [], undefined);
    expect({ answer, held, windows: browser.windows.length, open: browser.openWindows(), left, listed: await engine.list() }).toEqual({
      answer: { state: "cancelled", attempt, by: "caller" },
      held: 1,
      windows: 0,
      open: 0,
      left: { folders: [], stores: [], keys: [], rows: [0, 0] },
      listed: { accounts: [] },
    });
  });

  test("closes the window without a sign-in, or loses Chrome, and the two ends differ", async () => {
    const { engine, browser } = await worldOf("two-ends");
    const ends = [];
    for (const why of ["personClosed", "chromeEnded"] as const) {
      const attempt = await engine.start({ integration });
      await engine.waits(attempt);
      browser.closes(why);
      const { attempt: _, ...end } = { attempt: "", ...(await engine.ends(attempt)) };
      ends.push(end);
    }
    expect(ends).toEqual([{ state: "cancelled", by: "window" }, { error: "SessionUnavailable" }]);
  });

  test("signs in, and the window closes by itself once its page rests, with one question beside the window and one after it", async () => {
    const { engine, browser } = await worldOf("by-itself");
    const attempt = await engine.start({ integration });
    await engine.waits(attempt);
    browser.goes("/login");
    browser.signsIn("ann");
    browser.goes("/home");
    const ended = await engine.ends(attempt);
    const account = "account" in ended ? ended.account : "";
    expect({ ended, open: browser.openWindows(), asked: browser.asked.length, answer: await called(engine, "whoami", account) }).toEqual({ ended: { state: "connected", attempt, account }, open: 0, asked: 1, answer: expect.objectContaining({ result: { id: "ann" } }) });
  });

  test("and is nobody any more after the engine closed the window learns that no session is there and to sign in again, and not that they cancelled", async () => {
    const { engine, browser } = await worldOf("nobody-after");
    browser.script.beside = () => Effect.succeed({ _tag: "Subject", subject: "ann" });
    const attempt = await engine.start({ integration });
    await engine.waits(attempt);
    browser.goes("/home");
    await engine.ends(attempt);
    expect(lastReplyOf(engine)).toEqual({ _tag: "SessionUnavailable", signIn: true });
  });

  test("learns that no session is there and to sign in again when Chrome gave no answer any more, although they had signed in, and nobody asks the site again", async () => {
    const { root, engine, browser } = await worldOf("silent");
    const attempt = await engine.start({ integration });
    await engine.waits(attempt);
    browser.signsIn("ann");
    browser.closes("chromeSilent");
    await engine.ends(attempt);
    expect({ end: lastReplyOf(engine), asked: browser.asked.length, left: await leaves(root, [], undefined) }).toEqual({ end: { _tag: "SessionUnavailable", signIn: true }, asked: 0, left: { folders: [], stores: [], keys: [], rows: [0, 0] } });
  });

  test("learns at once that they have to close the window themselves, also in a follow that already knows of the waiting", async () => {
    const { engine, browser } = await worldOf("follow-finish");
    browser.script.beside = () => Effect.succeed({ _tag: "Denied" });
    const attempt = await engine.start({ integration });
    await engine.waits(attempt);
    const following = engine.follow(attempt, "waiting");
    browser.goes("/home");
    expect(await within(following, 5_000)).toEqual({ state: "waiting", attempt, finish: "close_window" });
  });

  test("closes the window themselves after two tabs beside it did not open", async () => {
    const { engine, browser } = await worldOf("unopened");
    browser.script.beside = () => Effect.succeed({ _tag: "Unopened" });
    const attempt = await engine.start({ integration });
    const finishes = [await engine.waits(attempt)];
    browser.goes("/home");
    await until(async () => Reflect.get(await engine.follow(attempt), "finish") === "close_window");
    finishes.push(await engine.follow(attempt));
    browser.signsIn("ann");
    browser.closes();
    expect({ finishes: finishes.map((reply) => Reflect.get(reply, "finish")), ended: stateOf(await engine.ends(attempt)) }).toEqual({ finishes: ["automatic", "close_window"], ended: "connected" });
  });

  test("and never closes the window holds up nothing else: an account of another site answers, and so does account list", async () => {
    const root = scratch("connect-beside");
    const other = freshSelector();
    await inRegistry(root, (registry) => registry.enrol(other, openIntegration, "one"));
    await seedAccounts(root, [other]);
    const browser = scriptedBrowser(root);
    const engine = await startedOn(root, browser);
    const attempt = await engine.start({ integration });
    await engine.waits(attempt);
    const beside = await within(called(engine, "list_stations", other), 5_000);
    const list = await within(engine.list(), 5_000);
    expect({ beside, attempts: typeof list === "string" ? list : list.attempts }).toEqual({ beside: expect.objectContaining({ result: { viewer: "nobody", stations: [] } }), attempts: [{ attempt, integration, state: "waiting" }] });
  });
});

describe("a person who repairs an account", () => {
  test("and is still signed in gets the account without a window", async () => {
    const { root, engine, browser, account } = await withAnn("signed-in");
    const [windows, asked] = [browser.windows.length, browser.asked.length];
    const ended = stateOf(await engine.ends(await engine.start({ account })));
    expect({ ended, windows: browser.windows.length - windows, asked: browser.asked.slice(asked), connection: (await rowOf(root, account))?.held?.connection }).toEqual({ ended: "connected", windows: 0, asked: [account], connection: 2 });
  });

  test("but signs in as another person gets an empty browser folder, and the label, messages, limits and grants stay", async () => {
    const { root, engine, browser, account } = await withAnn("other");
    await called(engine, "send_message", account, { conversation: "c-1", text: "Hello" }, "i-1");
    await called(engine, "get_conversation", account, { id: "c-1" });
    const kept = async () => ({
      list: await engine.list(),
      limits: await answerOf(actionOver(engine.target, "limit show", { account })),
      access: await answerOf(actionOver(engine.target, "client access", { principal: { entry: "desktop" } })),
      messages: storeRows(root, account, "SELECT kind, id FROM entity ORDER BY kind, id"),
      row: await rowOf(root, account),
    });
    const before = await kept();
    signedOut(root, account);
    const attempt = await engine.start({ account });
    await engine.waits(attempt);
    browser.signsIn("bob");
    browser.closes();
    const ended = await engine.ends(attempt);
    const folders = foldersIn(root);
    expect({ ended, folders, after: await kept(), messages: before.messages.length > 0 }).toEqual({ ended: { error: "AccountIdentityMismatch" }, folders: [], after: before, messages: true });
  });

  test("but signs in as another person sees the window close by itself, and learns that it is another account", async () => {
    const { root, engine, browser, account } = await withAnn("other-by-itself");
    signedOut(root, account);
    const attempt = await engine.start({ account });
    await engine.waits(attempt);
    browser.signsIn("bob");
    browser.goes("/home");
    expect({ ended: await engine.ends(attempt), folders: foldersIn(root) }).toEqual({ ended: { error: "AccountIdentityMismatch" }, folders: [] });
  });

  test("but signs in as another person and cancels gets a signed-out window at the next repair, and connects as the right person", async () => {
    const { root, engine, browser, account } = await withAnn("other-then-right");
    signedOut(root, account);
    const first = await engine.start({ account });
    await engine.waits(first);
    browser.signsIn("bob");
    const cancelled = stateOf(await engine.cancel(first));
    const second = await engine.start({ account });
    await engine.waits(second);
    const atOpening = signedInAs(root, account);
    browser.signsIn("ann");
    browser.closes();
    expect({ cancelled, atOpening, ended: stateOf(await engine.ends(second)), windows: browser.windows.length }).toEqual({ cancelled: "cancelled", atOpening: undefined, ended: "connected", windows: 3 });
  });

  test("but signs in as another person and cancels leaves the account as it was: a call of an assistant ends with SessionChanged, and the site gets no request", async () => {
    const root = scratch("connect-changed");
    const browser = scriptedBrowser(root);
    const first = await startedOn(root, browser);
    const account = await connectedAs(first, browser, "ann");
    await first.stop();
    grantedIn(root, { [account]: "readWrite" });
    const engine = await startedOn(root, browser);
    signedOut(root, account);
    const attempt = await engine.start({ account });
    await engine.waits(attempt);
    browser.signsIn("bob");
    await engine.cancel(attempt);
    await until(async () => browser.openWindows() === 0);
    const { outcome } = await assistantAt(engine.target);
    const answer = await outcome("whoami", { account });
    expect({ answer, requests: browser.site.requests(), connection: (await rowOf(root, account))?.held?.connection }).toEqual({ answer: "SessionChanged", requests: [], connection: 1 });
  });

  const until600 = Date.now() + 600_000;

  const reports: { readonly [name: string]: readonly [SignInReport | "no answer" | "silent Chrome", string] } = {
    "no subject": [{ _tag: "NoSubject" }, "AccountIdentityUnverified"],
    "a checkpoint": [{ _tag: "Checkpoint" }, "AccountCheckpoint"],
    "429": [{ _tag: "Throttled", until: until600, untilOrigin: "provider" }, "Cooldown"],
    "a denial": [{ _tag: "Denied" }, "RequestDenied"],
    "a changed site": [{ _tag: "Changed" }, "UpstreamChanged"],
    "no answer": ["no answer", "SessionUnavailable"],
    "a silent Chrome": ["silent Chrome", "SessionUnavailable"],
  };

  test("gets the class of what the site answered, and nothing changes: no subject, a checkpoint, 429, a denial, a changed site, no answer, a silent Chrome and a person of another scope", async () => {
    const { root, engine, browser, account } = await withAnn("reports");
    const state = async () => ({ row: await rowOf(root, account), list: await engine.list(), identity: inFenceFile(root, "SELECT account, scope, subject, label, folder FROM identity") });
    const before = await state();
    const seen: Record<string, string> = {};
    const asks: Record<string, number> = {};
    for (const [name, [report]] of Object.entries(reports)) {
      browser.script.report = { _tag: "SignedOut" };
      const attempt = await engine.start({ account });
      await engine.waits(attempt);
      const asked = browser.asked.length;
      browser.script.report = report;
      browser.closes();
      seen[name] = stateOf(await engine.ends(attempt));
      asks[name] = browser.asked.length - asked;
    }
    const unchanged = await state();
    browser.script.report = undefined;
    inFenceFile(root, "UPDATE identity SET scope = 'a former scope'");
    const attempt = await engine.start({ account });
    await engine.waits(attempt);
    browser.closes();
    const scoped = stateOf(await engine.ends(attempt));
    expect({ seen, asks, unchanged, scoped, signedIn: signedInAs(root, account), row: await rowOf(root, account) }).toEqual({
      seen: Object.fromEntries(Object.entries(reports).map(([name, [, error]]) => [name, error])),
      asks: Object.fromEntries(Object.keys(reports).map((name) => [name, name === "no answer" ? 3 : 1])),
      unchanged: before,
      scoped: "AccountIdentityUnverified",
      signedIn: "ann",
      row: before.row,
    });
  });

  const scopeIn = (root: string) => String(inFenceFile(root, "SELECT scope FROM identity")[0]?.[0]);

  const otherProbe = siteRecipeWith({ "operations.session.path": "/session/urn" });

  const afterUpdate = async (label: string, recipe: CompiledRecipe, left = false) => {
    const { root, engine, browser, account } = await withAnn(label);
    if (left) await callAction(engine.target, "account disconnect", { account });
    await engine.stop();
    const again = await startedOn(root, browser, { recipes: new Map([[integration, recipe]]) });
    const state = async () => ({ row: await rowOf(root, account), identity: inFenceFile(root, "SELECT * FROM identity"), folders: foldersIn(root), signedIn: signedInAs(root, account) });
    return { root, engine: again, browser, account, state, scope: scopeIn(root), windows: browser.windows.length };
  };

  test.each([
    ["asks the site another way and gets another form of the name", otherProbe, "urn:person:ann"],
    ["reads the name at another place, although the name is the same", siteRecipeWith({ "operations.session.subject": "#/account/urn" }), "ann"],
  ])("after an update that %s ends without a match, and the folder, the sign-in and the account stay", async (_, recipe, subject) => {
    const { engine, browser, account, state, windows } = await afterUpdate("no-match", recipe);
    const before = await state();
    browser.script.report = { _tag: "Subject", subject };
    const attempt = await engine.start({ account });
    const opened = stateOf(await engine.waits(attempt));
    browser.closes();
    const ended = await engine.ends(attempt);
    expect({ opened, windows: browser.windows.length - windows, ended, after: await state(), signedIn: before.signedIn }).toEqual({ opened: "waiting", windows: 1, ended: { error: "AccountIdentityUnverified" }, after: before, signedIn: "ann" });
  });

  test("after an update that asks another way and gets the same name connects without a window, and from then on tells another person apart", async () => {
    const { root, engine, browser, account, scope, windows } = await afterUpdate("same-name", otherProbe);
    const ended = stateOf(await engine.ends(await engine.start({ account })));
    const renewed = scopeIn(root);
    const without = browser.windows.length - windows;
    signedOut(root, account);
    const attempt = await engine.start({ account });
    await engine.waits(attempt);
    browser.signsIn("bob");
    browser.closes();
    expect({ ended, without, renewed: renewed !== scope, other: await engine.ends(attempt), folders: foldersIn(root), kept: scopeIn(root) === renewed }).toEqual({ ended: "connected", without: 0, renewed: true, other: { error: "AccountIdentityMismatch" }, folders: [], kept: true });
  });

  test("who left and adds the account again after an update that asks another way gets the old account back with its label", async () => {
    const { root, engine, browser, account, scope } = await afterUpdate("return-updated", otherProbe, true);
    const again = await connectedAs(engine, browser, "ann", "Another label");
    expect({ again, accounts: (await engine.list()).accounts.map(({ selector, label }) => [selector, label]), renewed: scopeIn(root) !== scope }).toEqual({ again: account, accounts: [[account, "Work"]], renewed: true });
  });

  test("after an update that asks the site the same way connects without a window, whatever else has changed, and the stored way stays", async () => {
    const { session } = fixtureRecipe.document.operations;
    const updated = siteRecipeWith({
      name: "Another name",
      "operations.whoIsThere": { ...session, class: "message", weight: 2 },
      "auth.probe": "whoIsThere",
      "tools.whoami.task.operation": "whoIsThere",
      "tools.get_conversation.description": "Another description.",
      "operations.getConversation.path": "/api/v2/conversations/{id}",
      "auth.errors": [{ status: 401, error: "SignedOut" }, { status: 403, error: "RequestDenied" }],
    });
    const { root, engine, browser, account, scope, windows } = await afterUpdate("same-probe", updated);
    expect({ ended: stateOf(await engine.ends(await engine.start({ account }))), windows: browser.windows.length - windows, scope: scopeIn(root) }).toEqual({ ended: "connected", windows: 0, scope });
  });

  const changing = async (label: string) => {
    const changes = changesOf();
    return { ...(await withAnn(label, { follow: changes.follow })), ...changes };
  };

  test("while a new recipe arrives is asked, judged and saved by the recipe it began with, then the new one takes its place, and a sign-in that begins during the change runs on the new one", async () => {
    const { root, engine, browser, account, replace } = await changing("replaced-in-repair");
    const scope = scopeIn(root);
    signedOut(root, account);
    const attempt = await engine.start({ account });
    await engine.waits(attempt);
    const storing = gate();
    const replacing = replace(otherProbe, storing.wait);
    const during = await within(storing.reached, 300);
    browser.signsIn("ann");
    browser.closes();
    const ended = stateOf(await engine.ends(attempt));
    await storing.reached;
    const kept = scopeIn(root) === scope;
    const next = engine.start({ account });
    const early = await within(next, 300);
    storing.open();
    await replacing;
    const after = stateOf(await engine.ends(await next));
    expect({ during, ended, kept, early, after, renewed: scopeIn(root) !== scope, folders: foldersIn(root).length }).toEqual({ during: "too late", ended: "connected", kept: true, early: "too late", after: "connected", renewed: true, folders: 1 });
  });

  test("while its recipe is withdrawn ends with RecipeRemoved, as a first sign-in does, their windows close, and no account and no folder comes or goes", async () => {
    const { root, engine, browser, account, withdraw } = await changing("withdrawn-in-repair");
    signedOut(root, account);
    const repair = await engine.start({ account });
    await engine.waits(repair);
    const before = await savedOf(root, account);
    await withdraw(fixtureRecipe);
    const repaired = await engine.ends(repair);
    const others = changesOf();
    const first = await worldOf("withdrawn-in-add", { recipes: new Map([[integration, fixtureRecipe]]), follow: others.follow });
    const adding = await first.engine.start({ integration });
    await first.engine.waits(adding);
    first.browser.signsIn("bob");
    await others.withdraw(fixtureRecipe);
    const added = await first.engine.ends(adding);
    await until(async () => foldersIn(first.root).length === 0);
    const later = [await engine.send({ account }), await engine.send({ integration }), await first.engine.send({ integration })];
    expect({ repaired, added, later, open: [browser.openWindows(), first.browser.openWindows()], accounts: (await first.engine.list()).accounts, folders: foldersIn(first.root), after: await savedOf(root, account) }).toEqual({
      repaired: { error: "RecipeRemoved" },
      added: { error: "RecipeRemoved" },
      later: [1, 2, 3].map(() => ({ error: "RecipeRemoved" })),
      open: [0, 0],
      accounts: [],
      folders: [],
      after: before,
    });
  });

  test("while the account is disconnected gets a cancel by the engine, in the check and in the window, and nothing is written", async () => {
    const { root, engine, browser, account } = await withAnn("disconnected");
    const answered = gate();
    browser.script.answered = answered;
    const checked = await engine.start({ account });
    await answered.reached;
    await callAction(engine.target, "account disconnect", { account });
    const left = await rowOf(root, account);
    answered.open();
    const inCheck = await engine.ends(checked);
    const afterCheck = await rowOf(root, account);
    browser.script.answered = undefined;
    await engine.ends(await engine.start({ account }));
    signedOut(root, account);
    const waiting = await engine.start({ account });
    await engine.waits(waiting);
    await callAction(engine.target, "account disconnect", { account });
    const inWindow = await engine.ends(waiting);
    expect({ inCheck, afterCheck, inWindow, state: (await rowOf(root, account))?.held?._tag }).toEqual({
      inCheck: { state: "cancelled", attempt: checked, by: "engine" },
      afterCheck: left,
      inWindow: { state: "cancelled", attempt: waiting, by: "engine" },
      state: "Disconnected",
    });
  });

  test("and cancels, then repairs again at once, gets a window after the former one has closed", async () => {
    const { root, engine, browser, account } = await withAnn("again");
    signedOut(root, account);
    const first = await engine.start({ account });
    await engine.waits(first);
    const closing = gate();
    browser.script.closing = closing;
    const cancelled = await within(engine.cancel(first), 5_000);
    const second = await engine.start({ account });
    await closing.reached;
    await Bun.sleep(200);
    const [during, windows] = [(await engine.list()).attempts, browser.windows.length];
    closing.open();
    const reached = stateOf(await engine.waits(second));
    expect({ cancelled, during, reached, windows: browser.windows.length - windows }).toEqual({
      cancelled: { state: "cancelled", attempt: first, by: "caller" },
      during: [{ attempt: second, integration, account, state: "opening" }],
      reached: "waiting",
      windows: 1,
    });
  });

  test("reads that a running action of the account finishes first", async () => {
    const { root, engine, browser, account } = await withAnn("busy");
    const reading = gate();
    browser.script.reading = reading;
    const running = called(engine, "whoami", account);
    await reading.reached;
    const opening = gate();
    browser.script.opening = opening;
    signedOut(root, account);
    const first = await engine.send({ account });
    reading.open();
    await running;
    const attempt = "attempt" in first ? first.attempt : "";
    const later = await engine.follow(attempt);
    opening.open();
    expect({ first, later, reached: stateOf(await engine.waits(attempt)) }).toEqual({ first: { state: "opening", attempt, wait: "running_action" }, later: { state: "opening", attempt }, reached: "waiting" });
  });

  test("of a paused account sends one probe, the account stays paused and its Chrome rests, while calls of assistants, account list and a start of the engine send nothing", async () => {
    const { root, engine, browser, account } = await withAnn("paused");
    await callAction(engine.target, "account pause", { account });
    await engine.stop();
    grantedIn(root, { [account]: "readWrite" });
    const before = [browser.asked.length, browser.site.requests().length];
    const again = await startedOn(root, browser);
    const { outcome } = await assistantAt(again.target);
    const answers = [await outcome("whoami", { account }), await outcome("ownmcp_account_list", {})];
    const list = await again.list();
    const alone = [browser.asked.length, browser.site.requests().length];
    const rests = browser.rested.length;
    const ended = stateOf(await again.ends(await again.start({ account })));
    const accounts = [{ selector: account, label: "Work", integration, executionPlacement: "device", state: "paused" as const, integrationInstalled: true }];
    const rested = await until(async () => browser.rested.length > rests);
    expect({ rested, answers, list, alone, ended, probes: browser.asked.length - (before[0] ?? 0), after: await again.list() }).toEqual({ rested: true, answers: ["AccountPaused", { accounts }], list: { accounts }, alone: before, ended: "connected", probes: 1, after: { accounts } });
  });

  test("whose keyring is locked at the start has the saved label in account list after the unlock, without a restart", async () => {
    const { root, engine, browser, account } = await withAnn("locked-label");
    await engine.stop();
    let locked = true;
    const again = await startedOn(root, browser, { fixture: { unavailable: () => locked, cause: "ItemLocked" } });
    const labels = async () => (await again.list()).accounts.map(({ selector, label }) => [selector, label]);
    const whileLocked = await labels();
    locked = false;
    expect({ whileLocked, unlocked: await labels() }).toEqual({ whileLocked: [[account, `${fixtureRecipe.document.name} 1`]], unlocked: [[account, "Work"]] });
  });

  const slowlyUnlocked = async (label: string) => {
    const { root, engine, browser, account } = await withAnn(label);
    await engine.stop();
    const service = { locked: true, asked: 0 };
    const { clock, pass, due } = heldClock(500);
    const keyring = Effect.suspend(() => {
      service.asked += 1;
      return Effect.as(Effect.sleep("60 seconds"), service.locked ? unavailable("DefaultLocked") : ready);
    });
    const again = await startedOn(root, browser, { clock, fixture: { credentials: { ...fileCredentials(root), keyring }, unavailable: () => service.locked, cause: "ItemLocked" } });
    const labels = async () => (await again.list()).accounts.map(({ label }) => label);
    return { account, again, service, pass, limited: (calls: number) => until(async () => service.asked > 0 && due(0.5) === calls), listed: () => within(labels(), 5_000) };
  };

  const numbered = [`${fixtureRecipe.document.name} 1`];

  test("whose key service does not answer has the accounts by their number after half a second", async () => {
    const { limited, pass, listed } = await slowlyUnlocked("silent-service");
    const list = listed();
    const inTime = await limited(1);
    await pass(0.5);
    expect({ inTime, list: await list }).toEqual({ inTime: true, list: numbered });
  });

  test("whose key service is slow has it asked once by all calls that arrive before its answer", async () => {
    const { account, again, service, limited, pass, listed } = await slowlyUnlocked("one-look");
    const together = [listed(), listed(), listed()];
    const attempts = actionOver(again.target, "attempt list", { tool: "send_message", account });
    await limited(3);
    await pass(0.5);
    const lists = await Promise.all(together);
    const later = listed();
    await limited(1);
    await pass(0.5);
    const seen = { lists, later: await later, asked: service.asked };
    await pass(60);
    expect({ ...seen, attempts: Result.isFailure(await attempts) }).toEqual({ lists: [numbered, numbered, numbered], later: numbered, asked: 1, attempts: true });
  });

  test("whose key service answers after the limit has the saved label in the next account list", async () => {
    const { service, limited, pass, listed } = await slowlyUnlocked("late-answer");
    service.locked = false;
    const first = listed();
    await limited(1);
    await pass(0.5);
    const early = await first;
    await pass(60);
    expect({ early, next: await listed() }).toEqual({ early: numbered, next: ["Work"] });
  });

  const unlockedWhenFull = async (disk: Disk, clock?: ConnectOptions["clock"]) => {
    const browser = scriptedBrowser(disk.root);
    const first = await startedOn(disk.root, browser, { fixture: { carrier: disk.carrier } });
    const account = await connectedAs(first, browser, "ann", "Work");
    await first.stop();
    let locked = true;
    const keyring = Effect.sync(() => (locked ? unavailable("DefaultLocked") : ready));
    const again = await startedOn(disk.root, browser, { ...(clock === undefined ? {} : { clock }), fixture: { carrier: disk.carrier, credentials: { ...fileCredentials(disk.root), keyring }, unavailable: () => locked, cause: "ItemLocked" } });
    disk.fill();
    locked = false;
    return {
      stop: again.stop,
      labels: async () => (await again.list()).accounts.map(({ label }) => label),
      attempts: () => answerOf(actionOver(again.target, "attempt list", { tool: "send_message", account })),
    };
  };

  test("whose disk is full when the keyring is unlocked has the accounts by their number, and the saved label once there is space", () =>
    onDisk("full-label", async (disk) => {
      const { stop, labels, attempts } = await unlockedWhenFull(disk);
      const [list, beside] = await Promise.all([labels(), attempts()]);
      disk.free();
      const after = await labels();
      await stop();
      expect({ list, beside, after }).toEqual({ list: numbered, beside: "StorageFull", after: ["Work"] });
    }));

  test("whose look at the key service failed on a full disk gets a new one with the next call, although the system clock went back", () =>
    onDisk("full-again", async (disk) => {
      const { clock, at } = shifted();
      const { stop, attempts } = await unlockedWhenFull(disk, clock);
      const refused = await attempts();
      at(new Date(Date.now() - 3_600_000).toISOString());
      disk.free();
      const after = await attempts();
      await stop();
      expect({ refused, after }).toEqual({ refused: "StorageFull", after: { attempts: [] } });
    }));

  test("whose key is gone learns that OwnMCP cannot open the data", async () => {
    const { root, engine, browser, account } = await withAnn("key");
    await engine.stop();
    rmSync(keyFile(root, { purpose: "journal", account: "fence", generation: "0" }));
    const again = await startedOn(root, browser);
    expect(await again.ends(await again.start({ account }))).toEqual({ error: "StoreRefused", reason: "key_missing" });
  });
});

describe("a sign-in and its engine", () => {
  test("ends with the engine, an open follow ends at once although the window closes slowly, and the next start finds nothing of the attempt", async () => {
    const { root, engine, browser } = await worldOf("stop");
    const attempt = await engine.start({ integration });
    await engine.waits(attempt);
    browser.signsIn("ann");
    const closing = gate();
    browser.script.closing = closing;
    const following = engine.follow(attempt, "waiting");
    await Bun.sleep(200);
    const stopping = engine.stop();
    const follow = await within(following, 1_000);
    await closing.reached;
    const held = browser.openWindows();
    closing.open();
    await stopping;
    const open = browser.openWindows();
    const again = await startedOn(root, browser);
    expect({ follow, held, open, left: await leaves(root, [], undefined), list: await again.list(), receipt: await again.follow(attempt) }).toEqual({
      follow: { error: "OutcomeUnknown" },
      held: 1,
      open: 0,
      left: { folders: [], stores: [], keys: [], rows: [0, 0] },
      list: { accounts: [] },
      receipt: { error: "ReceiptUnavailable" },
    });
  });

  test("ends beside every other one, so a window that closes slowly keeps no follow of another attempt open", async () => {
    const { root, browser, accounts } = await twoDisconnected("stop-beside");
    const { start, follow, close } = await directly(root, browser);
    const attempts: Array<string> = [];
    for (const account of accounts) attempts.push(await start({ account }));
    for (const attempt of attempts) await until(async () => (await follow(attempt)).state === "waiting");
    const closing = gate();
    browser.script.closing = closing;
    const following = Promise.all(attempts.map((attempt) => follow(attempt, "waiting")));
    await Bun.sleep(100);
    const stopping = close();
    const ends = await within(following, 1_000);
    const held = browser.openWindows();
    closing.open();
    await stopping;
    expect({ ends, held, open: browser.openWindows() }).toEqual({ ends: attempts.map((attempt) => ({ state: "cancelled", attempt, by: "engine" })), held: 2, open: 0 });
  });

  test("ends at once with an engine that stops during the check, and what is saved stays", async () => {
    const { root, browser, account, engine } = await withAnn("stop-check");
    await engine.stop();
    browser.script.report = { _tag: "SignedOut" };
    const { start, follow, close } = await directly(root, browser);
    const attempt = await start({ account });
    await until(async () => (await follow(attempt)).state === "waiting");
    const before = await savedOf(root, account);
    const asking = gate();
    browser.script.asking = asking;
    browser.closes();
    await asking.reached;
    const following = follow(attempt, "checking");
    await Bun.sleep(100);
    const stopping = close();
    const end = await within(following, 1_000);
    await stopping;
    expect({ end, after: await savedOf(root, account), signedIn: before.signedIn }).toEqual({ end: { state: "cancelled", attempt, by: "engine" }, after: before, signedIn: "ann" });
  });

  test("tells each caller of a change at once, whatever another caller has learned before", async () => {
    const { clock, due } = heldClock();
    const { engine, browser } = await worldOf("callers", { clock });
    const opening = gate();
    browser.script.opening = opening;
    const attempt = await engine.start({ integration });
    const present = await engine.follow(attempt);
    const following = [engine.follow(attempt, "opening"), engine.follow(attempt, "opening")];
    while (due(25) < following.length) await Bun.sleep(5);
    await opening.reached;
    opening.open();
    const waiting: Reply = { state: "waiting", attempt, finish: "automatic" };
    expect({ present, first: await Promise.race(following), untold: due(25) }).toEqual({ present: { state: "opening", attempt }, first: waiting, untold: 0 });
    let late: Reply | undefined;
    void engine.follow(attempt, "opening").then((reply) => (late = reply));
    while (late === undefined && due(25) === 0) await Bun.sleep(5);
    expect({ both: await Promise.all(following), late }).toEqual({ both: [waiting, waiting], late: waiting });
  });

  test("has a result that can be read for 600 seconds", async () => {
    const { clock, pass } = standingClock();
    const { engine, browser } = await worldOf("receipt", { clock });
    const attempt = await engine.start({ integration });
    await engine.waits(attempt);
    browser.closes();
    const end = await engine.ends(attempt);
    const after = async (seconds: number) => {
      await pass(seconds);
      return engine.follow(attempt);
    };
    expect({ end, at599: await after(599), at601: await after(2) }).toEqual({ end: { state: "cancelled", attempt, by: "window" }, at599: end, at601: { error: "ReceiptUnavailable" } });
  });
});

describe("an add and a repair of one site", () => {
  const joined = async (order: "add first" | "repair first") => {
    const world = await withAnn(order.replace(" ", "-"));
    const { root, engine, browser, account } = world;
    await callAction(engine.target, "account disconnect", { account });
    signedOut(root, account);
    const targets = order === "add first" ? [{ integration, label: "Another" }, { account }] as const : [{ account }, { integration, label: "Another" }] as const;
    const windows = browser.windows.length;
    const first = await engine.start(targets[0]);
    await engine.waits(first);
    return { ...world, first, later: targets[1], opened: () => browser.windows.length - windows };
  };

  test.each(["add first", "repair first"] as const)("are one attempt with one window while the account is disconnected, and its only browser folder is the saved one: %s", async (order) => {
    const { root, engine, browser, account, first, later, opened } = await joined(order);
    const answered = gate();
    browser.script.answered = answered;
    browser.signsIn("ann");
    browser.closes();
    await answered.reached;
    const second = await engine.start(later);
    answered.open();
    const ended = await engine.ends(second);
    const folder = folderOf(root, account);
    expect({ same: second === first, ended, windows: opened(), left: await leaves(root, [folder], account), signedIn: signedInAs(root, folder), list: await engine.list() }).toEqual({
      same: true,
      ended: { state: "connected", attempt: first, account },
      windows: 1,
      left: { folders: [folder], stores: [account], keys: [account], rows: [0, 0] },
      signedIn: "ann",
      list: { accounts: [{ selector: account, label: "Work", integration, executionPlacement: "device", state: "active", integrationInstalled: true }] },
    });
  });

  test("end for both callers when one of them cancels", async () => {
    const { engine, first, later } = await joined("add first");
    const second = await engine.start(later);
    const following = engine.follow(first, "waiting");
    await Bun.sleep(100);
    await engine.cancel(second);
    expect(await within(following, 1_000)).toEqual({ state: "cancelled", attempt: first, by: "caller" });
  });

  test("do not overlap when the repair was cancelled: the window of the add waits until the former one has closed", async () => {
    const { engine, browser, first, later, opened } = await joined("repair first");
    const closing = gate();
    browser.script.closing = closing;
    await engine.cancel(first);
    const second = await engine.start(later);
    await closing.reached;
    await Bun.sleep(200);
    const during = [stateOf(await engine.follow(second)), opened()];
    closing.open();
    expect({ during, reached: stateOf(await engine.waits(second)), windows: opened() }).toEqual({ during: ["opening", 1], reached: "waiting", windows: 2 });
  });

  test("do not join while the account is connected: the add learns the limit", async () => {
    const { root, engine, account } = await withAnn("limit-repair");
    signedOut(root, account);
    const repair = await engine.start({ account });
    await engine.waits(repair);
    expect({ add: await engine.send({ integration }), repair: stateOf(await engine.follow(repair)) }).toEqual({ add: { error: "AccountLimitReached" }, repair: "waiting" });
  });

  test("do not join while a disconnect ends the repair: the add gets its own window after that, and the account comes back", async () => {
    const { root, engine, browser, account } = await withAnn("join-disconnect");
    signedOut(root, account);
    const repair = await engine.start({ account });
    await engine.waits(repair);
    const retiring = gate();
    browser.script.retiring = retiring;
    const disconnecting = callAction(engine.target, "account disconnect", { account });
    await retiring.reached;
    const add = await engine.start({ integration });
    const during = stateOf(await engine.follow(add));
    retiring.open();
    await disconnecting;
    const ended = await engine.ends(repair);
    await engine.waits(add);
    browser.signsIn("ann");
    browser.closes();
    expect({ apart: add !== repair, during, ended, added: await engine.ends(add) }).toEqual({
      apart: true,
      during: "opening",
      ended: { state: "cancelled", attempt: repair, by: "engine" },
      added: { state: "connected", attempt: add, account },
    });
  });

  test("of two sites stand beside each other: the add does not wait for the window of the repair", async () => {
    const recipes = new Map([...fixtureRecipes, ["another-site", siteRecipeWith({ id: "another-site" })]]);
    const { root, engine, browser, account } = await withAnn("join-sites", { recipes });
    signedOut(root, account);
    await engine.waits(await engine.start({ account }));
    const add = await engine.start({ integration: "another-site" });
    await until(async () => browser.openWindows() === 2);
    expect({ add: stateOf(await engine.follow(add)), windows: browser.openWindows() }).toEqual({ add: "waiting", windows: 2 });
  });

  test("leave two disconnected accounts apart: each repair has its own attempt and window", async () => {
    const { root, browser, accounts } = await twoDisconnected("apart");
    const engine = await startedOn(root, browser);
    const windows = browser.windows.length;
    const attempts = [await engine.start({ account: accounts[0] }), await engine.start({ account: accounts[1] })];
    for (const attempt of attempts) await engine.waits(attempt);
    expect({ apart: new Set(attempts).size, windows: browser.windows.slice(windows).map(({ key }) => key) }).toEqual({ apart: 2, windows: [...accounts] });
  });

  test("open no window for a disconnected account while another one of the site is connected", async () => {
    const { root, browser, accounts } = await twoDisconnected("limit-return");
    const engine = await startedOn(root, browser);
    await connectedAs(engine, browser, "bob");
    const windows = browser.windows.length;
    expect({ refused: await engine.send({ account: accounts[0] }), windows: browser.windows.length - windows }).toEqual({ refused: { error: "AccountLimitReached" }, windows: 0 });
  });
});

describe("the time of a sign-in", () => {
  const slow = async (label: string) => {
    const { clock, pass } = standingClock();
    const world = await withAnn(label, { clock });
    signedOut(world.root, world.account);
    return { ...world, pass };
  };

  const checking = async (label: string) => {
    const world = await slow(label);
    const attempt = await world.engine.start({ account: world.account });
    await world.engine.waits(attempt);
    const asking = gate();
    world.browser.script.asking = asking;
    world.browser.signsIn("ann");
    world.browser.closes();
    await asking.reached;
    return { ...world, attempt, asking };
  };

  test("lets the site answer 40 seconds after the window", async () => {
    const { engine, pass, attempt, asking } = await checking("slow-answer");
    await pass(40);
    const during = stateOf(await engine.follow(attempt));
    asking.open();
    expect({ during, ended: stateOf(await engine.ends(attempt)) }).toEqual({ during: "checking", ended: "connected" });
  });

  test("ends 60 seconds after the window with the connection as the reason", async () => {
    const { engine, pass, attempt } = await checking("no-answer");
    await pass(58);
    const during = stateOf(await engine.follow(attempt));
    await pass(3);
    expect({ during, ended: stateOf(await engine.follow(attempt)) }).toEqual({ during: "checking", ended: "NetworkUnavailable" });
  });

  test("opens the window of a repair after 15 seconds without an answer, or after the first try that fails", async () => {
    const { engine, browser, account, pass } = await slow("look");
    const asking = gate();
    browser.script.asking = asking;
    const asked = browser.asked.length;
    const silent = await engine.start({ account });
    await asking.reached;
    await pass(13);
    const during = stateOf(await engine.follow(silent));
    await pass(3);
    const opened = stateOf(await engine.waits(silent));
    const once = browser.asked.length - asked;
    browser.script.asking = undefined;
    await engine.cancel(silent);
    browser.script.report = "no answer";
    const failing = await engine.start({ account });
    const later = stateOf(await engine.waits(failing));
    expect({ during, opened, once, later, asks: browser.asked.length - asked - once }).toEqual({ during: "opening", opened: "waiting", once: 1, later: "waiting", asks: 1 });
  });

  test("ends when the window has not opened after 90 seconds, and the window does not open later", async () => {
    const { engine, browser, account, pass } = await slow("no-window");
    const opening = gate();
    browser.script.opening = opening;
    const windows = browser.windows.length;
    const attempt = await engine.start({ account });
    await opening.reached;
    await pass(88);
    const during = stateOf(await engine.follow(attempt));
    await pass(3);
    const ended = stateOf(await engine.follow(attempt));
    opening.open();
    await Bun.sleep(100);
    expect({ during, ended, windows: browser.windows.length - windows }).toEqual({ during: "opening", ended: "SessionUnavailable", windows: 0 });
  });
});

describe("a person who cancels during the check", () => {
  test("gets the answer at once, and nothing of an add is left", async () => {
    const { root, engine, browser } = await worldOf("cancel-check-add");
    const attempt = await engine.start({ integration });
    await engine.waits(attempt);
    const asking = gate();
    browser.script.asking = asking;
    browser.signsIn("ann");
    browser.closes();
    await asking.reached;
    const answer = await within(engine.cancel(attempt), 5_000);
    const left = await leaves(root, [], undefined);
    expect({ answer, left, retired: browser.retired }).toEqual({ answer: { state: "cancelled", attempt, by: "caller" }, left: { folders: [], stores: [], keys: [], rows: [0, 0] }, retired: [attempt] });
  });

  test("gets the answer at once, and a repair leaves everything that is saved", async () => {
    const { root, engine, browser, account } = await withAnn("cancel-check-repair");
    browser.script.report = { _tag: "SignedOut" };
    const attempt = await engine.start({ account });
    await engine.waits(attempt);
    const before = await savedOf(root, account);
    const asking = gate();
    browser.script.asking = asking;
    browser.closes();
    await asking.reached;
    const answer = await within(engine.cancel(attempt), 5_000);
    expect({ answer, after: await savedOf(root, account), signedIn: before.signedIn }).toEqual({ answer: { state: "cancelled", attempt, by: "caller" }, after: before, signedIn: "ann" });
  });
});

describe("a repair of an account that is disconnected", () => {
  test("ends as cancelled by the engine when the account goes during the check and the site then gives no answer", async () => {
    const { root, engine, browser, account } = await withAnn("gone-check");
    signedOut(root, account);
    const attempt = await engine.start({ account });
    await engine.waits(attempt);
    const asking = gate();
    browser.script.asking = asking;
    browser.closes();
    await asking.reached;
    browser.script.report = "no answer";
    await callAction(engine.target, "account disconnect", { account });
    asking.open();
    expect(await engine.ends(attempt)).toEqual({ state: "cancelled", attempt, by: "engine" });
  });

  test("leaves no Chrome open when nobody signs in", async () => {
    const { root, engine, browser, account } = await withAnn("gone-chrome");
    await callAction(engine.target, "account disconnect", { account });
    signedOut(root, account);
    const attempt = await engine.start({ account });
    await engine.waits(attempt);
    const retired = browser.retired.length;
    browser.closes();
    const ended = stateOf(await engine.ends(attempt));
    expect({ ended, retired: await until(async () => browser.retired.slice(retired).includes(account)) }).toEqual({ ended: "cancelled", retired: true });
  });
});

describe("the end of a repair for another part of the engine", () => {
  test("answers a follow at once and returns after the window has closed, and a repair of another account runs on", async () => {
    const { root, browser, accounts } = await twoDisconnected("ended");
    const { start, follow, ended, repairs } = await directly(root, browser);
    const [account, other] = accounts;
    const [attempt, beside] = [await start({ account }), await start({ account: other })];
    for (const each of [attempt, beside]) await until(async () => (await follow(each)).state === "waiting");
    const closing = gate();
    browser.script.closing = closing;
    const following = follow(attempt, "waiting");
    let returned = false;
    const ending = ended(account).then(() => (returned = true));
    const end = await within(following, 1_000);
    await closing.reached;
    await Bun.sleep(100);
    const during = { returned, repairs: await repairs(account) };
    closing.open();
    await ending;
    const joined = await within(ended(freshSelector()), 1_000);
    expect({ end, during, after: await repairs(account), windows: browser.openWindows(), beside: [(await follow(beside)).state, await repairs(other)], joined }).toEqual({
      end: { state: "cancelled", attempt, by: "engine" },
      during: { returned: false, repairs: true },
      after: false,
      windows: 1,
      beside: ["waiting", true],
      joined: undefined,
    });
  });

  test("ends a repair that has not taken its first step, and the next repair gets its window", async () => {
    const { root, browser, accounts } = await twoDisconnected("ended-early");
    const { start, follow, connects } = await directly(root, browser);
    const [account] = accounts;
    const ending = Effect.runPromise(
      Effect.gen(function* () {
        yield* Effect.forkDetach(Effect.void);
        const started = start({ account });
        yield* connects.ended(account);
        return yield* Effect.promise(() => started);
      }),
    );
    const first = await within(ending, 1_000);
    const next = await start({ account });
    const opened = await until(async () => (await follow(next)).state === "waiting");
    expect({ first: first === "too late" ? first : await follow(first), opened }).toEqual({ first: { state: "cancelled", attempt: first, by: "engine" }, opened: true });
  });

  test("waits for a repair that is being saved, and that repair connects", async () => {
    const { root, engine, browser, account } = await withAnn("ended-saving");
    await engine.stop();
    const { start, follow, ended, repairs, turns } = await directly(root, browser);
    const answered = gate();
    browser.script.answered = answered;
    const attempt = await start({ account });
    await answered.reached;
    const turn = gate();
    const holding = Effect.runPromise(turns.inTurn(account, turn.wait));
    await turn.reached;
    answered.open();
    await until(async () => (await follow(attempt)).state === "checking");
    let returned = false;
    const ending = ended(account).then(() => (returned = true));
    await Bun.sleep(100);
    const during = { returned, repairs: await repairs(account) };
    turn.open();
    await Promise.all([ending, holding]);
    expect({ during, end: await follow(attempt), after: await repairs(account) }).toEqual({ during: { returned: false, repairs: true }, end: { state: "connected", attempt, account }, after: false });
  });
});

describe("a disk that is full", () => {
  test("ends an add with the space as the reason, and no reply names the folder of the attempt", async () => {
    const folders = new Set<string>();
    const root = scratch("connect-full");
    const browser = scriptedBrowser(root);
    const { fence, root: stores } = mirrorLayout(root);
    const engine = await startedOn(root, browser, {
      fixture: {
        executed: (file, statement) => {
          if (!file.startsWith(stores) || file.startsWith(fence) || !statement.startsWith("CREATE TABLE ownmcp_store")) return;
          folders.add(path.relative(stores, file).split(path.sep)[0] ?? "");
          throw Object.assign(new Error("database or disk is full"), { code: 13, osErrno: process.platform === "win32" ? 112 : 28 });
        },
      },
    });
    const ended = stateOf(await engine.ends(await engine.start({ integration })));
    const texts = [...engine.replies, ...engine.logs, JSON.stringify(await callAction(engine.target, "activity device", {}))];
    expect({ ended, folders: folders.size, named: [...folders].filter((folder) => texts.some((text) => text.includes(folder))) }).toEqual({ ended: "StorageFull", folders: 1, named: [] });
  });
});

const formsOfThePerson: ReadonlyArray<AccountConnectRequest> = (["present", "cancel"] as const).map((form) => ({ form, attempt: Bun.randomUUIDv7() }));

describe("an assistant", () => {
  test("gets GrantDenied for present and cancel of account connect, and account list shows it no running attempt", async () => {
    const used: Array<string> = [];
    const attempt = Bun.randomUUIDv7();
    const using = (form: string) => () => Effect.sync(() => (used.push(form), { state: "checking" as const, attempt }));
    const connects = Layer.succeed(Connects)({ start: using("start"), follow: using("follow"), present: using("present"), cancel: using("cancel"), startFor: using("startFor"), followFor: using("followFor"), givingUp: () => (change) => change, running: Effect.succeed([{ attempt, integration, state: "waiting" }]), ended: () => Effect.void, repairs: () => Effect.succeed(false), between: (_, work) => work, removed: Effect.void });
    const profiles = layerProfiles(path.join(scratch("connect-assistant"), "profiles.json"));
    const seen = await Effect.gen(function* () {
      const client = yield* connected;
      const answers = yield* Effect.forEach(formsOfThePerson, (request) => Effect.map(Effect.result(client["account connect"](request)), (answer) => (Result.isFailure(answer) ? answer.failure._tag : answer.success)));
      return { answers, list: Object.keys(yield* client["account list"]({})) };
    }).pipe(Effect.scoped, Effect.provide(layerActionsFor(actingAs("default")).pipe(Layer.provideMerge(Layer.mergeAll(connects, profiles.pipe(Layer.provide(layerNoPlatform)), layerNoPlatform)))), Effect.runPromise);
    expect({ ...seen, used }).toEqual({ answers: formsOfThePerson.map(() => "GrantDenied"), list: ["accounts"], used: [] });

    const { root, engine } = await withAnn("assistant");
    await engine.stop();
    grantedIn(root, {});
    const again = await startedOn(root, scriptedBrowser(root));
    const { listed, outcome } = await assistantAt(again.target);
    expect({ tools: (await listed()).filter((name) => name.includes("connect")).toSorted(), list: await outcome("ownmcp_account_list", {}) }).toEqual({ tools: ["ownmcp_account_connect", "ownmcp_account_disconnect"], list: { accounts: [] } });
  });
});

describe("the request of account connect", () => {
  test("takes the fields of its form alone, a label of 1 to 60 characters after trimming, and an attempt id of version 7", () => {
    const attempt = Bun.randomUUIDv7();
    const decode = Schema.decodeUnknownResult(accountConnect.payloadSchema);
    const answered = (value: unknown) => Result.match(decode(value), { onSuccess: (request) => request, onFailure: () => "refused" });
    const label = "é".repeat(60);
    expect([{ integration, label: ` ${label} ` }, { form: "start", account: "a" }, { form: "cancel", attempt }, { form: "follow", attempt, state: "waiting" }].map(answered)).toEqual([{ integration, label }, { form: "start", account: "a" }, { form: "cancel", attempt }, { form: "follow", attempt, state: "waiting" }]);
    const refused = [{}, { integration, account: "a" }, { account: "a", label }, { integration, label: `${label}x` }, { integration, label: "  " }, { account: "a".repeat(13) }, { attempt }, { form: "follow" }, { form: "follow", attempt, integration }, { form: "cancel", attempt: crypto.randomUUID() }, { form: "start", attempt }, { form: "present", attempt, state: "waiting" }, { form: "cancel", attempt, state: "waiting" }, { form: "follow", attempt, state: "connected" }, { integration, state: "opening" }];
    expect(refused.map(answered)).toEqual(refused.map(() => "refused"));
  });
});

test("a start with a label that shows nothing or reads in another order opens no window and no attempt", async () => {
  const root = scratch("connect-label");
  const browser = scriptedBrowser(root);
  const engine = await startedOn(root, browser);
  const refused = [];
  for (const label of ["\u200b", "Ann\u202e krow ta"]) refused.push(Result.match(await actionOver(engine.target, "account connect", { integration, label }), { onFailure: (error) => error, onSuccess: () => "started" }));
  await connectedAs(engine, browser, "Ann of the site", "Ann at work");
  const labels = (await engine.list()).accounts.map((account) => account.label);
  expect({ refused, windows: browser.windows.length, labels }).toMatchObject({ refused: [{ _tag: "InputInvalid", paths: ["/label"] }, { _tag: "InputInvalid", paths: ["/label"] }], windows: 1, labels: ["Ann at work"] });
});

describe("what is private", () => {
  test("the subject, the folder and the label stand in no log line, reply, error or byte of the registry, except the label in account list", async () => {
    const root = scratch("connect-private");
    const [ann, bob, label, tooLong] = ["Ann of the site", "Bob of the site", "Ann at work", "L".repeat(61)];
    const browser = scriptedBrowser(root);
    const engine = await startedOn(root, browser);
    const account = await connectedAs(engine, browser, ann, label);
    await callAction(engine.target, "account disconnect", { account });
    await connectedAs(engine, browser, ann, label);
    const folder = folderOf(root, account);
    signedOut(root, account);
    const attempt = await engine.start({ account });
    await engine.waits(attempt);
    browser.signsIn(bob);
    browser.closes();
    await engine.ends(attempt);
    const refused = JSON.stringify(await actionOver(engine.target, "account connect", { integration, label: tooLong }));
    const recorded = JSON.stringify(await callAction(engine.target, "activity device", {}));
    const labels = (await engine.list()).accounts.map((held) => held.label);
    await engine.stop();
    const registry = readdirSync(root).filter((name) => name.startsWith("accounts.sqlite")).map((name) => readFileSync(path.join(root, name)).toString("latin1"));
    const texts = [...engine.logs, ...engine.replies, refused, recorded, ...registry];
    const secrets = [ann, bob, label, tooLong, folder, Buffer.from(folder).toString("hex")];
    expect({ moved: folder !== account, found: secrets.filter((secret) => texts.some((text) => text.includes(secret))), labels, schema: Schema.is(accountList.successSchema)({ accounts: [] }) }).toEqual({ moved: true, found: [], labels: [label], schema: true });
  });
});
