import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import { InstalledChromes } from "@ownmcp.dev/browser/locator";
import { accountLayout } from "@ownmcp.dev/browser/profile";
import type { DataClass } from "@ownmcp.dev/contracts/account-data";
import type { CatalogError } from "@ownmcp.dev/contracts/errors";
import { grantDenied } from "@ownmcp.dev/core/grant";
import { Context, Duration, Effect, Exit, Layer, Logger, Result, Scope } from "effect";
import { connectedAs, connectEngineAt, enrolmentWith, scriptedBrowser, stableChrome } from "../test/connect-engine.ts";
import { scratch } from "../test/harness.ts";
import { fileCredentials } from "../test/mirror-start.ts";
import { type FixtureOptions, integration, platformAt } from "../test/platform-engine.ts";
import { gate, grantedIn, until } from "../test/registered-accounts.ts";
import { filledStoresIn, foldersIn, inFenceFile, keysIn, signedInAs, signIn } from "../test/saved-accounts.ts";
import { AccountData } from "./account-data.ts";
import { AccountTurns } from "./account-turns.ts";
import { AccountRegistry } from "./accounts.ts";
import { Connects, type ConnectTarget } from "./connect.ts";
import { installationIn } from "./clients/installation.ts";
import { platformOf } from "./engine.ts";
import { mirrorLayout } from "./mirror-layout.ts";
import { Profiles, stdio } from "./profiles.ts";
import { HeldRetry } from "./saved-accounts.ts";

const everything: ReadonlyArray<DataClass> = ["mirror", "browser"];

const closers: Array<() => Promise<unknown>> = [];

afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
});

const folderOf = (root: string, account: string) => String(inFenceFile(root, `SELECT folder FROM identity WHERE account = '${account}'`)[0]?.[0]);

const signedOut = (root: string, account: string) => rmSync(accountLayout(root, folderOf(root, account)).root, { recursive: true, force: true });

const unnamedIn = (root: string) => {
  const named = ["identity", "candidate", "removal"].flatMap((table) => inFenceFile(root, `SELECT folder FROM ${table}`).map(([folder]) => String(folder)));
  return foldersIn(root).filter((folder) => !named.includes(folder));
};

const leftIn = (root: string) => ({ folders: foldersIn(root), stores: filledStoresIn(root), keys: keysIn(root), people: inFenceFile(root, "SELECT account FROM identity").flat() });

const nothing = { folders: [], stores: [], keys: [], people: [] };

type Options = { readonly fixture?: (root: string) => FixtureOptions; readonly locating?: ReturnType<typeof gate>; readonly retry?: Duration.Duration };

const worldOf = async (label: string, { fixture = () => ({}), locating, retry = Duration.seconds(30) }: Options = {}) => {
  const root = scratch(`delete-repair-${label}`);
  const browser = scriptedBrowser(root);
  const engine = await connectEngineAt(root, browser);
  const account = await connectedAs(engine, browser, "ann");
  await engine.stop();
  grantedIn(root, { [account]: "read" });
  const scope = Scope.makeUnsafe();
  const chromes = Layer.succeed(InstalledChromes)(Effect.as(locating?.wait ?? Effect.void, [stableChrome]));
  const layer = platformOf(platformAt(root, fixture(root)).place, installationIn(root), Layer.merge(enrolmentWith(browser, [stableChrome]), chromes)).pipe(Layer.provide(Layer.merge(Logger.layer([]), Layer.succeed(HeldRetry)(retry))));
  const context = await Effect.runPromise(Scope.provide(Layer.build(layer), scope));
  closers.push(() => Effect.runPromise(Scope.close(scope, Exit.void)));
  const connects = Context.get(context, Connects);
  const turns = Context.get(context, AccountTurns);
  const answered = <A, E>(work: Effect.Effect<A, E>): Promise<unknown> => Effect.runPromise(Effect.map(Effect.result(work), Result.merge));
  const follow = (attempt: string) => Effect.runPromise(Effect.result(connects.follow(attempt)));
  const start = async (target: ConnectTarget = { account }) => (await Effect.runPromise(connects.start(target))).attempt;
  const reaches = async (attempt: string, wanted: ReadonlyArray<string>): Promise<unknown> => {
    let seen = await follow(attempt);
    await until(async () => {
      seen = await follow(attempt);
      return wanted.includes(Result.isSuccess(seen) ? seen.success.state : "failed");
    });
    return Result.merge(seen);
  };
  return {
    root,
    browser,
    account,
    turns,
    start,
    tried: (target: ConnectTarget = { account }) => answered(connects.start(target)),
    waits: (attempt: string) => reaches(attempt, ["waiting"]),
    ends: (attempt: string) => reaches(attempt, ["connected", "cancelled", "failed"]),
    disconnect: () => Effect.runPromise(turns.disconnect(account)),
    erase: (classes = everything, permitted: Effect.Effect<void, CatalogError> = Effect.void) => answered(Context.get(context, AccountData).erase(account, classes, permitted)),
    grantOf: async () => (await Effect.runPromise(Context.get(context, Profiles).grant(stdio("default")))).entries.map((entry) => [entry.kind === "account" && entry.account, entry.level]),
    stateOf: async (selector = account) => (await Effect.runPromise(Context.get(context, AccountRegistry).known)).find((row) => row.account === selector)?.held?._tag,
  };
};

const erased = { _tag: "Done", state: "erased", classes: everything.map((name) => ({ name, result: "erased" })) };

const messagesGone = { _tag: "Done", state: "disconnected", classes: [{ name: "mirror", result: "erased" }, { name: "browser", result: "retained" }] };

const cancelled = (attempt: string) => ({ state: "cancelled", attempt, by: "engine" });

const refusedWith = (text: string, reason?: string) => expect.objectContaining({ _tag: "InputInvalid", paths: ["/account"], details: expect.arrayContaining([{ origin: "core", text }]), ...(reason === undefined ? {} : { reason }) });

const beingDeleted = refusedWith("This account is being deleted. A new sign-in adds a new account.", "accountDeleting");

const unknown = refusedWith("No account of this name is connected on this device.");

describe("a deletion that waits for its account", () => {
  test("deletes nothing when its caller lost the right meanwhile", async () => {
    const { root, account, turns, disconnect, erase, stateOf } = await worldOf("right");
    await disconnect();
    const before = leftIn(root);
    const busy = gate();
    const turn = Effect.runPromise(turns.inTurn(account, busy.wait));
    await busy.reached;
    let permitted = true;
    const deletion = erase(everything, Effect.suspend(() => (permitted ? Effect.void : Effect.fail(grantDenied))));
    await Bun.sleep(100);
    permitted = false;
    busy.open();
    await turn;
    expect({ answer: await deletion, state: await stateOf(), left: leftIn(root) }).toEqual({ answer: grantDenied, state: "Disconnected", left: before });
  });
});

describe("a deletion that meets a repair of its account", () => {
  test.each([
    ["in its check", "asking", 0],
    ["while its window opens", "opening", 0],
    ["while the person signs in", "waiting", 1],
  ] as const)("ends the repair %s, and leaves no folder, store, key or person", async (_, phase, shown) => {
    const { root, browser, account, disconnect, start, waits, ends, erase, stateOf } = await worldOf(phase);
    await disconnect();
    if (phase !== "asking") signedOut(root, account);
    const held = gate();
    if (phase !== "waiting") browser.script[phase] = held;
    const windows = browser.windows.length;
    const attempt = await start();
    if (phase === "waiting") {
      await waits(attempt);
      browser.signsIn("ann");
    } else await held.reached;
    const deleted = await erase();
    expect({ deleted, end: await ends(attempt), left: leftIn(root), state: await stateOf(), open: browser.openWindows(), shown: browser.windows.length - windows }).toEqual({
      deleted: erased,
      end: cancelled(attempt),
      left: nothing,
      state: "Erased",
      open: 0,
      shown,
    });
  });

  test("lets a repair finish that is being saved, and the account that it connected keeps its data and its sign-in", async () => {
    const { root, browser, account, turns, disconnect, start, ends, erase, stateOf } = await worldOf("saving");
    await disconnect();
    const answered = gate();
    browser.script.answered = answered;
    const attempt = await start();
    await answered.reached;
    const turn = gate();
    const holding = Effect.runPromise(turns.inTurn(account, turn.wait));
    await turn.reached;
    answered.open();
    await Bun.sleep(200);
    const deleting = erase();
    await Bun.sleep(200);
    turn.open();
    const [deleted, end] = await Promise.all([deleting, ends(attempt), holding]);
    expect({ deleted, end, state: await stateOf(), signedIn: signedInAs(root, folderOf(root, account)), stores: filledStoresIn(root), keys: keysIn(root), unnamed: unnamedIn(root) }).toEqual({
      deleted: { _tag: "Refused", reason: "connected" },
      end: { state: "connected", attempt, account },
      state: "Active",
      signedIn: "ann",
      stores: [account],
      keys: [account],
      unnamed: [],
    });
  });

  test("ends a repair that starts just before the deletion begins, and that repair opens no window", async () => {
    const { root, browser, account, turns, disconnect, start, ends, erase, stateOf } = await worldOf("between");
    await disconnect();
    signedOut(root, account);
    const windows = browser.windows.length;
    const turn = gate();
    const holding = Effect.runPromise(turns.inTurn(account, turn.wait));
    await turn.reached;
    const deleting = erase();
    await Bun.sleep(200);
    const attempt = await start();
    await Bun.sleep(200);
    turn.open();
    const [deleted, end] = await Promise.all([deleting, ends(attempt), holding]);
    expect({ deleted, end, windows: browser.windows.length - windows, left: leftIn(root), state: await stateOf() }).toEqual({ deleted: erased, end: cancelled(attempt), windows: 0, left: nothing, state: "Erased" });
  });

  test("waits for a window that does not close, deletes nothing before, and then deletes everything", async () => {
    const { root, browser, account, disconnect, start, waits, ends, erase } = await worldOf("hangs");
    await disconnect();
    signedOut(root, account);
    const attempt = await start();
    await waits(attempt);
    browser.signsIn("ann");
    const closing = gate();
    browser.script.closing = closing;
    let over = false;
    const deleting = erase().finally(() => (over = true));
    await closing.reached;
    await Bun.sleep(500);
    const during = { over, stores: filledStoresIn(root), keys: keysIn(root), signedIn: signedInAs(root, folderOf(root, account)) };
    closing.open();
    expect({ during, deleted: await deleting, end: await ends(attempt), left: leftIn(root) }).toEqual({ during: { over: false, stores: [account], keys: [account], signedIn: "ann" }, deleted: erased, end: cancelled(attempt), left: nothing });
  });

  test("is refused for a connected account, and the repair of that account runs on", async () => {
    const { root, browser, account, start, waits, ends, erase, stateOf } = await worldOf("connected");
    signedOut(root, account);
    const attempt = await start();
    await waits(attempt);
    const deleted = await erase();
    browser.signsIn("ann");
    browser.closes();
    expect({ deleted, end: await ends(attempt), state: await stateOf(), stores: filledStoresIn(root) }).toEqual({ deleted: { _tag: "Refused", reason: "connected" }, end: { state: "connected", attempt, account }, state: "Active", stores: [account] });
  });
});

describe("a repair that meets a deletion of its account", () => {
  const heldKey = async (label: string) => {
    const removing = gate();
    const world = await worldOf(label, {
      fixture: (root) => {
        const credentials = fileCredentials(root);
        return { credentials: { ...credentials, remove: (ref) => Effect.andThen(removing.wait, credentials.remove(ref)) } };
      },
    });
    await world.disconnect();
    return { ...world, removing };
  };

  test("starts while everything is being deleted, opens no window and learns that the account is gone", async () => {
    const { root, browser, removing, start, ends, erase } = await heldKey("during");
    const windows = browser.windows.length;
    const deleting = erase();
    await removing.reached;
    const attempt = await start();
    await Bun.sleep(200);
    removing.open();
    expect({ deleted: await deleting, end: await ends(attempt), windows: browser.windows.length - windows, left: leftIn(root), unnamed: unnamedIn(root) }).toEqual({ deleted: erased, end: unknown, windows: 0, left: nothing, unnamed: [] });
  });

  test("starts while the messages alone are being deleted, waits for the end of that, and signs the account in again without a window", async () => {
    const { root, browser, account, removing, start, ends, erase } = await heldKey("part");
    const windows = browser.windows.length;
    const deleting = erase(["mirror"]);
    await removing.reached;
    const attempt = await start();
    await Bun.sleep(200);
    removing.open();
    expect({ deleted: await deleting, end: await ends(attempt), windows: browser.windows.length - windows, signedIn: signedInAs(root, folderOf(root, account)) }).toEqual({
      deleted: messagesGone,
      end: { state: "connected", attempt, account },
      windows: 0,
      signedIn: "ann",
    });
  });

  test("of another person after the messages alone were deleted leaves the account, and its own person signs it in again with its grants", async () => {
    const { browser, account, disconnect, start, waits, ends, erase, stateOf, grantOf } = await worldOf("stranger", { retry: Duration.millis(20) });
    await disconnect();
    const deleted = await erase(["mirror"]);
    browser.script.report = { _tag: "SignedOut" };
    const wrong = await start();
    await waits(wrong);
    browser.signsIn("bob");
    browser.script.report = undefined;
    browser.closes();
    const refused = await ends(wrong);
    await Bun.sleep(200);
    const state = await stateOf();
    const right = await start();
    await waits(right);
    browser.signsIn("ann");
    browser.closes();
    const end = await ends(right);
    expect({ deleted, refused, state, end, grants: await grantOf() }).toEqual({
      deleted: messagesGone,
      refused: expect.objectContaining({ _tag: "AccountIdentityMismatch" }),
      state: "Disconnected",
      end: { state: "connected", attempt: right, account },
      grants: [[account, "read"]],
    });
  });

  test("that began before the end of a deletion could be stored signs the account in, and that deletion no longer counts, not even when the messages alone are deleted later and another person signs in", async () => {
    let failing = false;
    let commits = 0;
    const { browser, account, disconnect, start, waits, ends, erase, stateOf } = await worldOf("unstored", {
      retry: Duration.millis(20),
      fixture: (root) => ({ commit: (file) => (failing && file === mirrorLayout(root).fence && ++commits > 2 ? "before" : undefined) }),
    });
    await disconnect();
    failing = true;
    const deleted = await erase();
    const attempt = await start();
    await waits(attempt);
    failing = false;
    await Bun.sleep(200);
    const during = await stateOf();
    browser.signsIn("ann");
    browser.closes();
    const end = await ends(attempt);
    await Bun.sleep(200);
    const back = await stateOf();
    await disconnect();
    const later = await erase(["mirror"]);
    browser.script.report = { _tag: "SignedOut" };
    const wrong = await start();
    await waits(wrong);
    browser.signsIn("bob");
    browser.script.report = undefined;
    browser.closes();
    const refused = await ends(wrong);
    await Bun.sleep(200);
    expect({ deleted, during, end, back, later, refused, state: await stateOf() }).toEqual({
      deleted: { ...erased, state: "deleting" },
      during: "Disconnected",
      end: { state: "connected", attempt, account },
      back: "Active",
      later: messagesGone,
      refused: expect.objectContaining({ _tag: "AccountIdentityMismatch" }),
      state: "Disconnected",
    });
  });

  test("that cannot cancel the old deletion is refused and connects nothing, and the next one signs the account in", async () => {
    let failing = false;
    let commits = 0;
    let refusing = false;
    const { browser, account, disconnect, start, waits, ends, erase, stateOf } = await worldOf("uncancelled", {
      fixture: (root) => ({
        commit: (file) => (failing && file === mirrorLayout(root).fence && ++commits > 2 ? "before" : undefined),
        executed: (file, statement) => {
          if (refusing && file === mirrorLayout(root).fence && /^(?:INSERT|UPDATE|DELETE)/u.test(statement)) throw new Error("The fixture register failed before the write ran.");
        },
      }),
    });
    await disconnect();
    failing = true;
    const deleted = await erase();
    failing = false;
    const first = await start();
    await waits(first);
    refusing = true;
    browser.signsIn("ann");
    browser.closes();
    const refused = await ends(first);
    const state = await stateOf();
    refusing = false;
    const next = await start();
    expect({ deleted, refused, state, next: await ends(next) }).toEqual({
      deleted: { ...erased, state: "deleting" },
      refused: { _tag: "StoreLocked" },
      state: "Disconnected",
      next: { state: "connected", attempt: next, account },
    });
  });

  test("starts after the browser data alone was deleted, opens a window, and the account comes back with its stored content", async () => {
    const { root, browser, account, disconnect, start, waits, ends, erase } = await worldOf("browser-gone");
    await disconnect();
    const windows = browser.windows.length;
    const deleted = await erase(["browser"]);
    const attempt = await start();
    await waits(attempt);
    browser.signsIn("ann");
    browser.closes();
    expect({ deleted, end: await ends(attempt), windows: browser.windows.length - windows, stores: filledStoresIn(root), signedIn: signedInAs(root, folderOf(root, account)) }).toEqual({
      deleted: { _tag: "Done", state: "disconnected", classes: [{ name: "browser", result: "erased" }, { name: "mirror", result: "retained" }] },
      end: { state: "connected", attempt, account },
      windows: 1,
      stores: [account],
      signedIn: "ann",
    });
  });

  test("has read the account before a deletion and begins after it, starts no Chrome and opens no window, and the next one signs the account in again", async () => {
    const locating = gate();
    const { root, browser, account, disconnect, start, ends, erase } = await worldOf("stale", { locating });
    await disconnect();
    const [windows, asked] = [browser.windows.length, browser.asked.length];
    const starting = start();
    await locating.reached;
    const deleted = await erase(["mirror"]);
    signedOut(root, account);
    locating.open();
    const attempt = await starting;
    const end = await ends(attempt);
    const shown = { windows: browser.windows.length - windows, chromes: browser.asked.length - asked };
    signIn(root, folderOf(root, account), "ann");
    const next = await start();
    expect({ deleted, end, shown, next: await ends(next) }).toEqual({ deleted: messagesGone, end: cancelled(attempt), shown: { windows: 0, chromes: 0 }, next: { state: "connected", attempt: next, account } });
  });

  test("has read the account before everything was deleted and begins after it, opens no window and learns that the account is gone", async () => {
    const locating = gate();
    const { root, browser, disconnect, start, ends, erase } = await worldOf("late", { locating });
    await disconnect();
    const windows = browser.windows.length;
    const starting = start();
    await locating.reached;
    const deleted = await erase();
    locating.open();
    expect({ deleted, end: await ends(await starting), windows: browser.windows.length - windows, left: leftIn(root) }).toEqual({ deleted: erased, end: unknown, windows: 0, left: nothing });
  });

  test("is refused while a class is held, connects once that class is gone, and is refused for good while the account is being deleted, whose person then gets a new account", async () => {
    const { root, browser, account, disconnect, start, tried, waits, ends, erase, stateOf } = await worldOf("open");
    await disconnect();
    const stuck = `${mirrorLayout(root).fileOf(account, "g1")}-journal`;
    const windows = browser.windows.length;
    mkdirSync(path.join(stuck, "inner"), { recursive: true });
    const part = await erase(["mirror"]);
    const beside = await ends(await start());
    rmSync(stuck, { recursive: true });
    await erase(["mirror"]);
    const again = await ends(await start());
    await disconnect();
    mkdirSync(path.join(stuck, "inner"), { recursive: true });
    const rest = await erase();
    const state = await stateOf();
    const refused = await tried();
    rmSync(stuck, { recursive: true });
    await erase();
    const gone = await tried();
    const shown = browser.windows.length - windows;
    const attempt = await start({ integration });
    await waits(attempt);
    browser.signsIn("ann");
    browser.closes();
    const fresh = await ends(attempt);
    expect({ part, beside, again, rest, state, refused, gone, shown, fresh, unnamed: unnamedIn(root) }).toEqual({
      part: { _tag: "Done", state: "disconnected", classes: [{ name: "mirror", result: "held", cause: "fileError" }, { name: "browser", result: "retained" }] },
      beside: refusedWith("OwnMCP still deletes data of this account. Try again once that is done.", "dataDeleting"),
      again: { state: "connected", attempt: expect.any(String), account },
      rest: { _tag: "Done", state: "deleting", classes: [{ name: "mirror", result: "held", cause: "fileError" }, { name: "browser", result: "erased" }] },
      state: "Deleting",
      refused: beingDeleted,
      gone: unknown,
      shown: 0,
      fresh: { state: "connected", attempt, account: expect.not.stringMatching(account) },
      unnamed: [],
    });
  });
});
