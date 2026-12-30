import { afterEach, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import path from "node:path";
import type { Grant, Level } from "@ownmcp.dev/contracts/grant";
import { Deferred, Effect, type Schema } from "effect";
import { type ConnectEngine, connectedAs, connectEngineAt, type Reply } from "../test/connect-engine.ts";
import { siteRecipeWith } from "../test/edited-recipe.ts";
import { scratch } from "../test/harness.ts";
import { actionOver, callAction, grantOver, integration, shifted } from "../test/platform-engine.ts";
import { type PageAnswer, probedBrowser } from "../test/probed-browser.ts";
import { answerOf, assistantAt, closeAll, until } from "../test/registered-accounts.ts";

const engines: Array<ConnectEngine> = [];

afterEach(async () => {
  await closeAll();
  for (const engine of engines.splice(0).reverse()) await engine.stop();
});

const start = Date.parse("2100-03-10T10:00:00.000Z");

const recipe = siteRecipeWith({ "auth.signedOut": [{ location: "/login" }], "auth.errors": [{ status: 401, error: "SignedOut" }, { status: 403, error: "RequestDenied" }, { status: 429, error: "Cooldown" }] });

const limited: PageAnswer = { status: 429, headers: { "retry-after": "600" } };

const denied: PageAnswer = { status: 999 };

const forbidden: PageAnswer = { status: 403 };

const loginPage: PageAnswer = { redirect: "/login" };

const withoutCookie: PageAnswer = { cookie: "csrf", header: "x-csrf-token" };

type Place = "beside the window" | "after the window";

type Target = { readonly integration: string } | { readonly account: string };

type Told = { readonly answer: unknown; readonly minutes?: number; readonly source?: unknown };

const fieldOf = (value: unknown, name: string): unknown => Reflect.get(Object(value), name);

const timeIn = (value: unknown) => {
  const wait = Date.parse(String(fieldOf(value, "until"))) - start;
  return Number.isNaN(wait) ? {} : { minutes: Math.floor(wait / 60_000), source: fieldOf(value, "untilOrigin") };
};

const waitingIn = (reply: Reply) => {
  const shown: unknown = JSON.parse(JSON.stringify(reply));
  return { state: fieldOf(shown, "state"), finish: fieldOf(shown, "finish"), cooldown: timeIn(fieldOf(shown, "cooldown")) };
};

const worldOf = async (label: string) => {
  const root = scratch(`site-pause-${label}`);
  writeFileSync(path.join(root, "profiles.json"), JSON.stringify({ profiles: [{ id: "default", desktopControl: true }] }));
  const browser = probedBrowser(root, recipe);
  const { windows, openWindows, goes, closes, signsIn } = browser.scripted;
  const time = shifted();
  const at = (seconds: number) => time.at(new Date(start + seconds * 1_000).toISOString());
  at(0);
  const started = async () => {
    const engine = await connectEngineAt(root, browser, { clock: time.clock, recipes: new Map([[integration, recipe]]) });
    engines.push(engine);
    return engine;
  };
  let engine = await started();

  const answers = (answer?: PageAnswer) => void (browser.script.probe = answer === undefined ? undefined : Effect.succeed(answer));

  const told = (): Told => {
    const reply: unknown = JSON.parse(engine.replies.at(-1) ?? "{}");
    return { answer: fieldOf(reply, "state") ?? fieldOf(reply, "_tag"), ...timeIn(reply) };
  };

  const counted = async <A>(work: () => Promise<A>) => {
    const [asked, tabs, shown] = [browser.requests().length, browser.tabsBeside(), windows.length];
    const value = await work();
    const requests = browser.requests().slice(asked);
    const probes = requests.filter((request) => request === "GET /session").length;
    return { value, sent: { probes, others: requests.length - probes, tabs: browser.tabsBeside() - tabs, windows: windows.length - shown } };
  };

  const begun = async (target: Target) => {
    const { value, sent } = await counted(async () => {
      const reply = await engine.send(target);
      if (!("attempt" in reply)) return "";
      await engine.waits(reply.attempt);
      return reply.attempt;
    });
    return { attempt: value, opened: { starts: value !== "", ...told(), ...sent } };
  };

  const settles = (attempt: string) => until(async () => openWindows() === 0 || fieldOf(await engine.follow(attempt), "finish") === "close_window");

  const closed = async (attempt: string) => {
    const { sent } = await counted(async () => {
      if (openWindows() > 0) closes();
      await engine.ends(attempt);
    });
    return { ...told(), ...sent };
  };

  const signIn = async (target: Target, place: Place) => {
    const { attempt, opened } = await begun(target);
    const { sent } = await counted(async () => {
      if (place === "after the window") return;
      goes("/home");
      await settles(attempt);
    });
    return { opened, beside: sent, ended: await closed(attempt) };
  };

  const called = async (account: string, tool: string, input: Schema.JsonObject = {}, intentId?: string) => {
    const { value, sent } = await counted(() => answerOf(actionOver(engine.target, "tool call", { tool, account, input, ...(intentId === undefined ? {} : { intentId }) })));
    return { answer: value, requests: sent.probes + sent.others };
  };

  const allows = (levels: { readonly [account: string]: Level }, present: ReadonlyArray<string>) => {
    const grant: Grant = {
      principal: { entry: "stdio", profile: "default" },
      selection: { kind: "namedAccounts" },
      newTools: "level",
      known: [],
      entries: Object.entries(levels).map(([account, level]) => ({ kind: "account", account, integration, level, exceptions: [] })),
    };
    return grantOver(engine.target, grant, present);
  };

  return {
    browser,
    at,
    answers,
    counted,
    begun,
    closed,
    signIn,
    called,
    allows,
    goes,
    signsIn,
    openWindows,
    engine: () => engine,
    connected: () => connectedAs(engine, browser.scripted, "ann"),
    disconnect: (account: string) => callAction(engine.target, "account disconnect", { account }),
    restart: async () => {
      await engine.stop();
      engine = await started();
    },
  };
};

const nothing = { probes: 0, others: 0, tabs: 0, windows: 0 };

const oneCheck = { ...nothing, probes: 1, others: 1 };

const opensWindow = { starts: true, answer: "waiting", ...nothing, windows: 1 };

const cooldownOf = (minutes: number, source = "provider"): Told => ({ answer: "Cooldown", minutes, source });

const refused = { starts: false, ...cooldownOf(10), ...nothing };

const connects = { answer: "connected", ...oneCheck };

const answersAnn = { answer: expect.objectContaining({ result: { id: "ann" } }), requests: 1 };

describe("a wait that a site asked for in the sign-in of a new person", () => {
  test.each<readonly [string, Place, PageAnswer, Told, number]>([
    ["a 429 with 600 seconds", "beside the window", limited, cooldownOf(10), 660],
    ["a 429 with 600 seconds", "after the window", limited, cooldownOf(10), 660],
    ["a 999 without a time", "beside the window", denied, cooldownOf(60, "core"), 3_660],
    ["a 999 without a time", "after the window", denied, cooldownOf(60, "core"), 3_660],
  ])("%s at the check %s, is the answer to the next sign-in with no request and no window, and after it a window opens", async (_, place, answer, cooldown, over) => {
    const { at, answers, signIn, begun } = await worldOf("add");
    answers(answer);
    const first = await signIn({ integration }, place);
    at(60);
    const second = await begun({ integration });
    at(over);
    const third = await begun({ integration });
    expect({ first, second: second.opened, third: third.opened }).toEqual({
      first: place === "beside the window" ? { opened: opensWindow, beside: { ...nothing, probes: 1, tabs: 1 }, ended: { ...cooldown, ...nothing } } : { opened: opensWindow, beside: nothing, ended: { ...cooldown, ...oneCheck } },
      second: { starts: false, ...cooldown, ...nothing },
      third: opensWindow,
    });
  });

  test("is not a bare 403: the next sign-in opens a window", async () => {
    const { answers, signIn, begun } = await worldOf("denied");
    answers(forbidden);
    const { ended } = await signIn({ integration }, "after the window");
    expect({ ended, next: (await begun({ integration })).opened }).toEqual({ ended: { answer: "RequestDenied", ...oneCheck }, next: opensWindow });
  });

  test("stops no other account of the site: it connects again and answers a call, and a new sign-in still waits", async () => {
    const { at, answers, signIn, begun, called, connected, disconnect } = await worldOf("other");
    const account = await connected();
    await disconnect(account);
    answers(limited);
    await signIn({ integration }, "after the window");
    answers();
    at(60);
    const waits = await begun({ integration });
    const repair = await begun({ account });
    const call = await called(account, "whoami");
    await disconnect(account);
    expect({ waits: waits.opened, repair: repair.opened, call, still: (await begun({ integration })).opened }).toEqual({
      waits: refused,
      repair: { starts: true, ...connects },
      call: answersAnn,
      still: refused,
    });
  });

  test("stays when the person cancels right after the 429", async () => {
    const { browser, at, answers, begun, engine, goes } = await worldOf("cancel");
    answers(limited);
    const { attempt } = await begun({ integration });
    const asked = browser.requests().length;
    goes("/home");
    await until(async () => browser.requests().length > asked);
    const cancelled = await engine().cancel(attempt);
    at(60);
    expect({ cancelled, next: (await begun({ integration })).opened }).toEqual({ cancelled: { state: "cancelled", attempt, by: "caller" }, next: refused });
  });

  test.each(["a new account", "a known account"] as const)("that only the second address of the site asked for goes to %s, which connects: its repair waits, and its calls at the first address answer", async (whose) => {
    const { browser, at, begun, closed, signsIn, called, connected, disconnect, engine } = await worldOf("second");
    if (whose === "a known account") await disconnect(await connected());
    const { attempt } = await begun({ integration });
    signsIn("ann");
    browser.script.otherProbe = limited;
    const ended = await closed(attempt);
    browser.script.otherProbe = undefined;
    const accounts = (await engine().list()).accounts.map(({ selector }) => selector);
    const [account = ""] = accounts;
    const call = await called(account, "whoami");
    at(60);
    expect({ ended, accounts: accounts.length, call, repair: (await begun({ account })).opened }).toEqual({
      ended: connects,
      accounts: 1,
      call: answersAnn,
      repair: refused,
    });
  });

  test("ends the check although the second address of the site gave no answer, and the check does not ask that address again", async () => {
    const { browser, answers, signIn } = await worldOf("second-lost");
    answers(limited);
    browser.script.otherProbe = { lost: "Failed to fetch" };
    expect((await signIn({ integration }, "after the window")).ended).toEqual({ ...cooldownOf(10), ...oneCheck });
  });

  test("that only the second address asked for holds the calls of a known account there", async () => {
    const { browser, begun, closed, signsIn, called, connected, disconnect } = await worldOf("second-calls");
    const account = await connected();
    await disconnect(account);
    const { attempt } = await begun({ integration });
    signsIn("ann");
    browser.script.otherProbe = limited;
    await closed(attempt);
    browser.script.otherProbe = undefined;
    expect(await called(account, "send_transport", { conversation: "c-1", text: "hello" }, "i-1")).toEqual({ answer: "Cooldown", requests: 0 });
  });
});

describe("a wait that a site asked for from a saved account", () => {
  test("in a call, is the answer to its repair with no request and no window, and after it the repair asks the site", async () => {
    const { at, answers, begun, called, connected } = await worldOf("call-repair");
    const account = await connected();
    answers(limited);
    const call = await called(account, "whoami");
    answers();
    at(60);
    const repair = await begun({ account });
    at(660);
    expect({ call, repair: repair.opened, later: (await begun({ account })).opened }).toEqual({ call: { answer: "Cooldown", requests: 1 }, repair: refused, later: { starts: true, ...connects } });
  });

  test("in the check before the window of a repair, opens no window, and is the answer to its next call and its next repair", async () => {
    const { at, answers, begun, called, connected } = await worldOf("repair");
    const account = await connected();
    answers(limited);
    const first = await begun({ account });
    answers();
    at(60);
    expect({ first: first.opened, call: await called(account, "whoami"), second: (await begun({ account })).opened }).toEqual({
      first: { starts: true, ...cooldownOf(10), ...oneCheck },
      call: { answer: "Cooldown", requests: 0 },
      second: refused,
    });
  });

  test("in a call that runs while its repair starts, is the answer to that repair, which does not ask the same address", async () => {
    const { browser, begun, called, connected, counted } = await worldOf("call-beside-repair");
    const account = await connected();
    const [asked, released] = [Deferred.makeUnsafe<void>(), Deferred.makeUnsafe<void>()];
    browser.script.probe = Effect.as(Effect.andThen(Deferred.succeed(asked, undefined), Deferred.await(released)), limited);
    const { value, sent } = await counted(async () => {
      const call = called(account, "whoami");
      await Effect.runPromise(Deferred.await(asked));
      const repair = begun({ account });
      await Bun.sleep(500);
      await Effect.runPromise(Deferred.succeed(released, undefined));
      const { answer } = await call;
      return { call: answer, repair: (await repair).opened };
    });
    expect({ ...value, probes: sent.probes }).toEqual({ call: "Cooldown", repair: expect.objectContaining(cooldownOf(10)), probes: 1 });
  });

  test("and that was deleted since, is the answer to a new sign-in before its window", async () => {
    const { at, answers, begun, called, connected, disconnect, engine } = await worldOf("deleted");
    const account = await connected();
    answers(limited);
    await called(account, "whoami");
    answers();
    await disconnect(account);
    await callAction(engine().target, "account delete-data", { account, classes: ["mirror", "browser"] });
    at(60);
    const waits = await begun({ integration });
    at(660);
    expect({ waits: waits.opened, later: (await begun({ integration })).opened }).toEqual({ waits: refused, later: opensWindow });
  });

  test.each(["of a new person", "of a saved account"] as const)("in a sign-in %s, holds after a restart of the engine", async (whose) => {
    const { at, answers, begun, closed, connected, restart } = await worldOf("restart");
    const target = whose === "of a new person" ? { integration } : { account: await connected() };
    answers(limited);
    const { attempt } = await begun(target);
    await closed(attempt);
    answers();
    await restart();
    at(60);
    expect((await begun(target)).opened).toEqual(refused);
  });
});

describe("a wait that a site asks for from an account while its sign-in window is open", () => {
  const cooling = { state: "waiting", finish: "close_window", cooldown: { minutes: 10, source: "provider" } };

  const openedUnder = async (label: string) => {
    const world = await worldOf(label);
    const { browser, answers, begun, called, connected, engine } = world;
    const account = await connected();
    answers(withoutCookie);
    const { attempt } = await begun({ account });
    answers();
    browser.script.reply = (operation) => (operation === "getConversation" ? limited : undefined);
    const before = waitingIn(await engine().follow(attempt));
    const following = engine().follow(attempt, "waiting");
    const call = await called(account, "get_conversation", { id: "c-1" });
    const asked = Date.now();
    const told = waitingIn(await following);
    return { ...world, account, attempt, before, call, told, atOnce: Date.now() - asked < 5_000 };
  };

  test("is told at once to the one who follows and to one who comes later, the window stays, and nobody asks the site when the person signs in", async () => {
    const { attempt, before, call, told, atOnce, at, counted, goes, signsIn, openWindows, engine } = await openedUnder("window");
    const late = waitingIn(await engine().follow(attempt));
    at(60);
    signsIn("ann");
    const { sent } = await counted(async () => {
      goes("/home");
      await Bun.sleep(1_500);
    });
    expect({ before, call, told, atOnce, late, sent, open: openWindows() }).toEqual({
      before: { state: "waiting", finish: "automatic", cooldown: {} },
      call: { answer: "Cooldown", requests: 2 },
      told: cooling,
      atOnce: true,
      late: cooling,
      sent: nothing,
      open: 1,
    });
  });

  test("ends the attempt with its time and no request when the window is closed before it is over, and the next repair after it starts anew", async () => {
    const { account, attempt, at, begun, closed, signsIn } = await openedUnder("window-early");
    at(60);
    signsIn("ann");
    const ended = await closed(attempt);
    at(660);
    expect({ ended, next: (await begun({ account })).opened }).toEqual({ ended: { ...cooldownOf(10), ...nothing }, next: { starts: true, ...connects } });
  });

  test("still stands in the answer after it is over, the engine asks nothing by itself, and the site is asked once after the person has closed the window", async () => {
    const { attempt, at, closed, counted, goes, signsIn, engine } = await openedUnder("window-late");
    at(660);
    signsIn("ann");
    const { value, sent } = await counted(async () => {
      goes("/home");
      await Bun.sleep(1_500);
      return waitingIn(await engine().follow(attempt));
    });
    expect({ value, sent, ended: await closed(attempt) }).toEqual({ value: cooling, sent: nothing, ended: connects });
  });

  test("and asks for again at the one check after the window, ends the attempt with the new time, which is the answer to a start right after it", async () => {
    const { account, attempt, at, answers, begun, closed, signsIn } = await openedUnder("window-again");
    at(660);
    signsIn("ann");
    answers(limited);
    const ended = await closed(attempt);
    answers();
    expect({ ended, next: (await begun({ account })).opened }).toEqual({ ended: { ...cooldownOf(21), ...oneCheck }, next: { starts: false, ...cooldownOf(21), ...nothing } });
  });

  test("is told at once when the window already waits for the person to close it, and so is a longer wait of the second address", async () => {
    const { browser, answers, begun, called, connected, engine, goes } = await worldOf("window-denied");
    const account = await connected();
    answers(withoutCookie);
    const { attempt } = await begun({ account });
    answers(forbidden);
    goes("/home");
    await until(async () => waitingIn(await engine().follow(attempt)).finish === "close_window");
    answers();
    const before = waitingIn(await engine().follow(attempt));
    const toldAfter = async (seconds: string, tool: string, input: Schema.JsonObject) => {
      browser.script.reply = () => ({ status: 429, headers: { "retry-after": seconds } });
      const following = engine().follow(attempt, "waiting");
      await called(account, tool, input, tool === "send_transport" ? "i-1" : undefined);
      const asked = Date.now();
      const told = waitingIn(await following);
      return { told, atOnce: Date.now() - asked < 5_000 };
    };
    const first = await toldAfter("600", "get_conversation", { id: "c-1" });
    const second = await toldAfter("1200", "send_transport", { conversation: "c-1", text: "hello" });
    expect({ before, first, second }).toEqual({
      before: { state: "waiting", finish: "close_window", cooldown: {} },
      first: { told: cooling, atOnce: true },
      second: { told: { ...cooling, cooldown: { minutes: 20, source: "provider" } }, atOnce: true },
    });
  });
});

describe("a wait that a site asked for, to an assistant", () => {
  test("is the answer to its sign-in with the same time, GrantDenied comes first without the right, and after the wait a window opens", async () => {
    const { at, answers, allows, begun, called, connected, counted, engine } = await worldOf("assistant");
    const account = await connected();
    await allows({ [account]: "readWrite" }, [account]);
    const assistant = await assistantAt(engine().target);
    const asks = (target: Target) => counted(() => assistant.outcome("ownmcp_account_connect", target));
    answers(loginPage);
    await called(account, "whoami");
    answers(limited);
    await begun({ account });
    answers();
    at(60);
    const waits = await asks({ account });
    const text = JSON.stringify(await assistant.called("ownmcp_account_connect", { account }));
    await allows({}, [account]);
    const unseen = await asks({ account });
    await allows({ [account]: "readWrite" }, [account]);
    answers(loginPage);
    at(660);
    const later = await asks({ account });
    expect({ waits, named: text.includes("2100-03-10T10:10:"), unseen, later: fieldOf(later.value, "state") }).toEqual({ waits: { value: "Cooldown", sent: nothing }, named: true, unseen: { value: "GrantDenied", sent: nothing }, later: "opening" });
  });

  test("of two minutes holds its next start for these two minutes alone: Cooldown after one, and a window after three", async () => {
    const { at, answers, closed, counted, engine } = await worldOf("assistant-short");
    const assistant = await assistantAt(engine().target);
    const asks = () =>
      counted(async () => {
        const reply = await assistant.outcome("ownmcp_account_connect", { integration });
        const attempt = fieldOf(reply, "attempt");
        if (typeof attempt === "string") await engine().waits(attempt);
        return typeof attempt === "string" ? attempt : reply;
      });
    const first = await asks();
    answers({ status: 429, headers: { "retry-after": "120" } });
    const ended = await closed(String(first.value));
    answers();
    at(60);
    const waits = await asks();
    at(180);
    const later = await asks();
    expect({ ended: ended.answer, waits, later: later.sent, same: later.value === first.value }).toEqual({ ended: "Cooldown", waits: { value: "Cooldown", sent: nothing }, later: { ...nothing, windows: 1 }, same: false });
  });

  test("in the sign-in of a new person that was cancelled, is the answer before the result of that sign-in", async () => {
    const { browser, at, answers, begun, counted, goes, engine } = await worldOf("assistant-add");
    const assistant = await assistantAt(engine().target);
    const asks = () => counted(() => assistant.outcome("ownmcp_account_connect", { integration }));
    answers(limited);
    const { attempt } = await begun({ integration });
    const asked = browser.requests().length;
    goes("/home");
    await until(async () => browser.requests().length > asked);
    await engine().cancel(attempt);
    at(60);
    const waits = await asks();
    at(720);
    const later = await asks();
    expect({ waits, later: fieldOf(later.value, "state") }).toEqual({ waits: { value: "Cooldown", sent: nothing }, later: "opening" });
  });
});
