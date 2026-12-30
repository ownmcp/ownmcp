import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { errorMeta, toToolResult } from "@ownmcp.dev/contracts/errors";
import type { Grant } from "@ownmcp.dev/contracts/grant";
import { LimitShown } from "@ownmcp.dev/contracts/settings";
import type { CompiledRecipe } from "@ownmcp.dev/format/document";
import { Effect, Result, Schema } from "effect";
import { type ConnectEngine, connectedAs, connectEngineAt } from "../test/connect-engine.ts";
import { siteRecipeWith } from "../test/edited-recipe.ts";
import { type Disk, onDisk } from "../test/full-disk.ts";
import { scratch } from "../test/harness.ts";
import { actionOver, callAction, grantOver, integration, shifted } from "../test/platform-engine.ts";
import { type PageAnswer, probedBrowser, type ProbedBrowser } from "../test/probed-browser.ts";
import { answerOf, assistantAt, closeAll, gate, grantedIn, inRegistry, joinedIn, startedAt, until } from "../test/registered-accounts.ts";
import { freshSelector, registryFile } from "./account-registry.ts";

const engines: Array<ConnectEngine> = [];

afterEach(async () => {
  await closeAll();
  for (const engine of engines.splice(0).reverse()) await engine.stop();
});

const everyAccount: Grant = { principal: { entry: "stdio", profile: "default" }, selection: { kind: "allAccounts", defaultLevel: "readWrite" }, newTools: "level", known: [], entries: [] };

const guards = { "auth.checkpoint": [{ location: "/checkpoint/challenge" }, { text: "Verify it is you" }], "auth.signedOut": [{ location: "/login" }] };

const guarded = siteRecipeWith(guards);

const start = Date.parse("2100-03-10T10:00:00.000Z");

const checked: PageAnswer = { redirect: "/checkpoint/challenge/token-7" };

const signedOut: PageAnswer = { redirect: "/login" };

const unauthorized: PageAnswer = { status: 401 };

const needsCookie: PageAnswer = { cookie: "csrf", header: "x-csrf-token" };

const signs = { AccountCheckpoint: checked, SignedOut: signedOut } as const;

const decodeLimits = Schema.decodeUnknownSync(Schema.toType(LimitShown));

const isSession = (request: string) => request === "GET /session";

const worldOf = async (label: string, recipe: CompiledRecipe = guarded, disk?: Disk) => {
  const root = disk?.root ?? scratch(`signed-out-${label}`);
  const browser = probedBrowser(root, recipe);
  const time = shifted();
  const at = (seconds: number) => time.at(new Date(start + seconds * 1_000).toISOString());
  at(0);
  const installed = new Map([[integration, recipe]]);
  const started = async () => {
    const engine = await connectEngineAt(root, browser, { clock: time.clock, recipes: installed, ...(disk === undefined ? {} : { fixture: { carrier: disk.carrier } }) });
    engines.push(engine);
    await grantOver(engine.target, everyAccount);
    return engine;
  };
  let engine = await started();
  const install = (next: CompiledRecipe) => void installed.set(integration, next);
  const account = await connectedAs(engine, browser.scripted, "ann", "Work");
  const call = (tool: string, input: Schema.JsonObject = {}, intentId?: string) => answerOf(actionOver(engine.target, "tool call", { tool, account, input, ...(intentId === undefined ? {} : { intentId }) }));
  await call("whoami");
  const showing = async <A>(answer: PageAnswer | undefined, work: () => Promise<A>) => {
    browser.script.probe = answer === undefined ? undefined : Effect.succeed(answer);
    const result = await work();
    browser.script.probe = undefined;
    return result;
  };
  const probed = (answer: PageAnswer | undefined, seconds?: number) => {
    if (seconds !== undefined) at(seconds);
    return showing(answer, () => call("whoami"));
  };
  const during = async <A>(work: () => Promise<A>) => {
    const [requests, starts] = [browser.requests().length, browser.starts()];
    const value = await work();
    return { value, requests: browser.requests().slice(requests), starts: browser.starts() - starts };
  };
  return {
    root,
    browser,
    account,
    at,
    call,
    probed,
    during,
    showing,
    install,
    engine: () => engine,
    assistant: async () => (await assistantAt(engine.target)).outcome,
    stateOf: async () => (await engine.list()).accounts.find(({ selector }) => selector === account)?.state,
    restart: async () => {
      await engine.stop();
      engine = await started();
    },
    repaired: async () => {
      const attempt = await engine.start({ account });
      const reply = await engine.waits(attempt);
      if ("state" in reply && reply.state === "waiting") browser.scripted.closes();
      return engine.ends(attempt);
    },
  };
};

const ann = expect.objectContaining({ result: { id: "ann" } });

const gated = (browser: ProbedBrowser, answers: ReadonlyArray<PageAnswer | undefined>) => {
  const held = gate();
  const left = [...answers];
  let first = true;
  browser.script.probe = Effect.suspend(() => {
    const answer = left.shift();
    if (!first) return Effect.succeed(answer);
    first = false;
    return Effect.as(held.wait, answer);
  });
  return held;
};

describe("an account whose site shows a security check or a login page", () => {
  test.each(["AccountCheckpoint", "SignedOut"] as const)("answers %s to ten calls of two callers with no request, also after its Chrome has ended", async (mark) => {
    const { browser, probed, during, call, assistant, stateOf } = await worldOf("ten");
    const outcome = await assistant();
    const first = await during(() => probed(signs[mark]));
    const five = async () => {
      const answers = [];
      for (const id of ["c-1", "c-2"]) answers.push(await call("get_conversation", { id }), await outcome("get_conversation", { id }));
      return [...answers, await call("whoami")];
    };
    const open = await during(five);
    browser.endsChrome();
    const ended = await during(five);
    expect({ first, open, ended, state: await stateOf() }).toEqual({
      first: { value: mark, requests: ["GET /session"], starts: 0 },
      open: { value: Array(5).fill(mark), requests: [], starts: 0 },
      ended: { value: Array(5).fill(mark), requests: [], starts: 0 },
      state: mark === "SignedOut" ? "signedOut" : "checkpoint",
    });
  });

  test.each([
    ["AccountCheckpoint", "checkpoint"],
    ["SignedOut", "signed_out"],
  ] as const)("is %s with a link to the account for an assistant with the right to it, and without that right the answer is the one for an account that does not exist", async (mark, column) => {
    const root = scratch("signed-out-link");
    const [granted = "", hidden = "", fine = ""] = await joinedIn(root, 3);
    grantedIn(root, { [granted]: "readWrite" });
    const db = new Database(registryFile(root));
    db.query(`UPDATE account SET ${column} = 1 WHERE selector IN (?, ?)`).run(granted, hidden);
    db.close();
    const { target } = await startedAt(root, () => Effect.die(new Error("No browser starts here.")));
    const { called } = await assistantAt(target);
    const asked = async (args: { readonly [key: string]: string }) => (await called("whoami", args)).result;
    const [named, unnamed, refused, ...others] = [await asked({ account: granted }), await asked({}), await asked({ account: hidden }), await asked({ account: fine }), await asked({ account: freshSelector() })];
    expect({ named, unnamed }).toMatchObject({ named: toToolResult({ _tag: mark, account: granted }), unnamed: toToolResult({ _tag: mark, account: granted }) });
    expect([refused, ...others]).toEqual([refused, refused, refused]);
    expect(refused).toMatchObject({ isError: true, _meta: { [errorMeta]: { class: "GrantDenied" } } });
    expect(JSON.stringify([named, unnamed, refused])).not.toContain(hidden);
    expect(JSON.stringify(refused)).not.toContain("ownmcp://");
    expect(await actionOver(target, "tool call", { tool: "whoami", account: granted, input: {} })).toEqual(Result.fail({ _tag: mark, account: granted }));
  });

  test("keeps its mark after a restart, after a day, and after a pause and a resume, which names the check", async () => {
    const { account, at, probed, during, call, restart, engine, stateOf } = await worldOf("holds");
    await probed(checked);
    const held = await during(async () => {
      await restart();
      const restarted = await call("whoami");
      at(86_400);
      const nextDay = await call("whoami");
      const paused = [await callAction(engine().target, "account pause", { account }), await call("whoami")];
      const resumed = [await callAction(engine().target, "account resume", { account }), await call("whoami")];
      return { restarted, nextDay, paused, resumed };
    });
    expect({ held, state: await stateOf() }).toEqual({
      held: { value: { restarted: "AccountCheckpoint", nextDay: "AccountCheckpoint", paused: [{ account, state: "paused" }, "AccountPaused"], resumed: [{ account, state: "checkpoint" }, "AccountCheckpoint"] }, requests: [], starts: 0 },
      state: "checkpoint",
    });
  });

  test.each(["AccountCheckpoint", "SignedOut"] as const)("answers the next call after a repair ended %s", async (mark) => {
    const { probed, repaired, call, stateOf, account } = await worldOf("repaired");
    const before = await probed(signs[mark]);
    const end = await repaired();
    expect({ before, end, state: await stateOf(), next: await call("whoami") }).toEqual({ before: mark, end: { state: "connected", attempt: expect.any(String), account }, state: "active", next: ann });
  });

  test("leaves the answer of a call as it is when the mark cannot be stored, asks the site again at the next call, and names it in the log", async () => {
    const { root, browser, probed, during, engine, stateOf } = await worldOf("unstored");
    const db = new Database(registryFile(root));
    db.exec("CREATE TRIGGER full BEFORE UPDATE ON account BEGIN SELECT RAISE(ABORT, 'no space'); END");
    db.close();
    const seen = await during(async () => [await probed(checked), await probed(checked), await probed(signedOut)]);
    const warnings = engine().logs.filter((line) => line.startsWith("What the site showed")).length;
    expect({ seen, warnings, rests: browser.rests(), state: await stateOf() }).toEqual({ seen: { value: ["AccountCheckpoint", "AccountCheckpoint", "SignedOut"], requests: ["GET /session", "GET /session", "GET /session"], starts: 0 }, warnings: 3, rests: 0, state: "active" });
  });

  test.each(["AccountCheckpoint", "SignedOut"] as const)("%s on a disk that gets full under the probe is not stored: the call names the full disk, nothing leaves while it is full, and the next probe marks the account once there is space", (mark) =>
    onDisk(`signed-out-${mark}`, async (disk) => {
      const { browser, call, during, engine, probed, stateOf } = await worldOf("full", guarded, disk);
      browser.script.probe = Effect.sync(() => {
        disk.fill();
        return signs[mark];
      });
      const seen = await during(() => call("whoami"));
      const full = await during(async () => [await call("whoami"), await call("send_message", { conversation: "c-1", text: "hello" }, "i-1")]);
      const unmarked = await stateOf();
      disk.free();
      const next = await during(() => probed(signs[mark]));
      const marked = await during(() => call("whoami"));
      const state = await stateOf();
      await engine().stop();
      expect({ seen, full, unmarked, next, marked, state }).toEqual({
        seen: { value: "StorageFull", requests: ["GET /session"], starts: 0 },
        full: { value: ["StorageFull", "StorageFull"], requests: [], starts: 0 },
        unmarked: "active",
        next: { value: mark, requests: ["GET /session"], starts: 0 },
        marked: { value: mark, requests: [], starts: 0 },
        state: mark === "SignedOut" ? "signedOut" : "checkpoint",
      });
    }));

  test("answers a stored conversation and the receipt of a repeated write, and neither while it is paused", async () => {
    const { account, engine, probed, during, call } = await worldOf("stored");
    const read = () => call("get_conversation", { id: "c-1" });
    const write = () => call("send_message", { conversation: "c-1", text: "hello" }, "i-1");
    const written = await write();
    const live = await read();
    await probed(signedOut);
    const marked = await during(async () => ({ read: await read(), unread: await call("get_conversation", { id: "c-2" }), write: await write(), fresh: await call("send_message", { conversation: "c-1", text: "new" }, "i-2") }));
    await callAction(engine().target, "account pause", { account });
    expect({ written, marked, paused: await read() }).toEqual({
      written: expect.objectContaining({ result: { id: "c-1-m2" } }),
      marked: { value: { read: expect.objectContaining({ result: Reflect.get(Object(live), "result"), observation: expect.objectContaining({ source: "mirror" }) }), unread: "SignedOut", write: expect.objectContaining({ result: { duplicateOf: expect.any(String), outcome: "committed" } }), fresh: "SignedOut" }, requests: [], starts: 0 },
      paused: "AccountPaused",
    });
  });
});

describe("a 401 at the probe", () => {
  test("marks the account and rests its Chrome at the second time after 60 seconds, a good probe between them starts anew, and 59 seconds are too few", async () => {
    const { browser, probed, during, call, stateOf } = await worldOf("twice");
    const states: Array<unknown> = [];
    const answers = [];
    for (const [seconds, answer] of [[0, unauthorized], [30, undefined], [70, unauthorized], [129, unauthorized], [131, unauthorized]] as const) {
      answers.push(await probed(answer, seconds));
      states.push([await stateOf(), browser.rests()]);
    }
    expect({ answers, states, after: await during(() => call("whoami")) }).toEqual({
      answers: ["SignedOut", ann, "SignedOut", "SignedOut", "SignedOut"],
      states: [["active", 0], ["active", 0], ["active", 0], ["active", 0], ["signedOut", 1]],
      after: { value: "SignedOut", requests: [], starts: 0 },
    });
  });

  test("counts the same when the cookie of the probe is missing, which sends nothing", async () => {
    const { probed, during, stateOf } = await worldOf("cookie-twice");
    const states: Array<unknown> = [];
    const answers = [];
    for (const [seconds, answer] of [[0, needsCookie], [30, undefined], [70, needsCookie], [129, needsCookie], [131, needsCookie]] as const) {
      answers.push(await during(() => probed(answer, seconds)));
      states.push(await stateOf());
    }
    const missing = { value: "SignedOut", requests: [], starts: 0 };
    expect({ answers, states }).toEqual({ answers: [missing, { value: ann, requests: ["GET /session"], starts: 0 }, missing, missing, missing], states: ["active", "active", "active", "active", "signedOut"] });
  });

  test("before a restart and one after it mark the account", async () => {
    const { probed, restart, stateOf } = await worldOf("across");
    await probed(unauthorized, 0);
    const before = await stateOf();
    await restart();
    await probed(unauthorized, 61);
    expect({ before, after: await stateOf() }).toEqual({ before: "active", after: "signedOut" });
  });

  test("of another origin of the site marks nothing", async () => {
    const { call, at, stateOf, browser } = await worldOf("beside");
    const write = (text: string) => call("send_transport", { conversation: "c-1", text }, text);
    browser.script.otherProbe = signedOut;
    const answers = [await write("one")];
    at(70);
    answers.push(await write("two"));
    expect({ answers, state: await stateOf() }).toEqual({ answers: ["SignedOut", "SignedOut"], state: "active" });
  });
});

describe("an answer that proves no sign-out", () => {
  test("a 403 that the recipe reads as signed out, a 429 and a 999 with the text of a check mark nothing", async () => {
    const recipe = siteRecipeWith({ ...guards, "auth.errors": [{ status: 401, error: "SignedOut" }, { status: 403, error: "SignedOut" }, { status: 429, error: "Cooldown" }] });
    const { probed, stateOf, call } = await worldOf("denied", recipe);
    const hour = 3_600;
    const text = "Verify it is you";
    const answers = [await probed({ status: 403 }, 0), await probed({ status: 403 }, 90), await probed({ status: 999, body: text }, 200), await probed({ status: 429, body: text }, 2 * hour)];
    const state = await stateOf();
    expect({ answers, state, later: await probed(undefined, 4 * hour), next: await call("whoami") }).toEqual({ answers: ["SignedOut", "SignedOut", "RequestDenied", "Cooldown"], state: "active", later: ann, next: ann });
  });

  test("the text of a check beside the name of the person, as in a message of somebody else, stops that call alone and counts as a good probe, and without a name it marks", async () => {
    const { probed, stateOf } = await worldOf("preview");
    const page = (id: string): PageAnswer => ({ status: 200, body: JSON.stringify({ account: { id }, preview: "Verify it is you" }) });
    const answers = [await probed(unauthorized, 0), await probed(page("ann"), 30), await probed(unauthorized, 70), await probed(page("ann"), 80), await probed(undefined, 90)];
    const state = await stateOf();
    const nameless = await probed(page(""), 100);
    expect({ answers, state, nameless, after: await stateOf() }).toEqual({ answers: ["SignedOut", "AccountCheckpoint", "SignedOut", "AccountCheckpoint", ann], state: "active", nameless: "AccountCheckpoint", after: "checkpoint" });
  });

  test("a 401 or a check page as the reply to the call itself marks nothing while the probe names the person", async () => {
    const { browser, at, call, stateOf } = await worldOf("reply");
    const answers = [];
    for (const [seconds, reply] of [[0, { status: 401 }], [90, { status: 401 }], [180, { status: 200, body: "Verify it is you" }]] as const) {
      at(seconds);
      browser.script.reply = (operation) => (operation === "getConversation" ? reply : undefined);
      answers.push(await call("get_conversation", { id: "c-1" }));
    }
    browser.script.reply = undefined;
    expect({ answers, state: await stateOf(), next: await call("get_conversation", { id: "c-1" }) }).toEqual({ answers: ["SignedOut", "SignedOut", "SessionChanged"], state: "active", next: expect.objectContaining({ result: expect.objectContaining({ id: "c-1" }) }) });
  });

  test("a probe whose cookie scripts cannot read is a changed site", async () => {
    const { browser, probed, during, stateOf } = await worldOf("cookie");
    browser.script.cookies.push({ name: "csrf", httpOnly: true });
    expect({ unreadable: await during(() => probed(needsCookie)), state: await stateOf() }).toEqual({ unreadable: { value: "UpstreamChanged", requests: [], starts: 0 }, state: "active" });
  });
});

describe("a 401 as the reply to a write", () => {
  test("leaves the write unknown although the recipe declares no effect, an equal call sends nothing, and the probes of the next calls sign the account out", async () => {
    const declared = [{ status: 401, equal: { "#/conversationId": { from: "input", field: "conversation" } }, outcome: "zeroEffect" }];
    const { account, assistant, browser, during, probed, stateOf } = await worldOf("write", siteRecipeWith({ ...guards, "operations.sendMessage.outcomes": declared }));
    browser.script.reply = (operation) => {
      if (operation !== "sendMessage") return undefined;
      browser.script.probe = Effect.succeed(unauthorized);
      return { status: 401, body: JSON.stringify({ conversationId: "c-1" }) };
    };
    const outcome = await assistant();
    const write = () => outcome("send_message", { account, conversation: "c-1", text: "hello" });
    const first = await write();
    const equal = await during(write);
    const next = [await probed(unauthorized, 1), await stateOf(), await probed(unauthorized, 62), await stateOf()];
    expect({ first, equal, next }).toEqual({ first: "OutcomeUnknown", equal: { value: "OutcomeUnknown", requests: [], starts: 0 }, next: ["SignedOut", "active", "SignedOut", "signedOut"] });
  });
});

describe("calls that run while an account gets its mark", () => {
  const spentOf = async (engine: ConnectEngine, account: string) => Object.fromEntries(decodeLimits(await callAction(engine.target, "limit show", { account })).limits.map(({ key, name, spent }) => [name === null ? key : `${key} ${name}`, spent]));

  test("a read and a write that wait for the probe send nothing and use up no limit, and the same write is sent once after a repair", async () => {
    const { browser, account, engine, call, during, repaired } = await worldOf("waiting");
    const write = () => call("send_message", { conversation: "c-1", text: "hello" }, "i-1");
    const before = await spentOf(engine(), account);
    const held = gated(browser, [checked]);
    const cut = await during(async () => {
      const first = call("whoami");
      await held.reached;
      const waiting = [call("get_conversation", { id: "c-1" }), write()];
      await Bun.sleep(300);
      held.open();
      return Promise.all([first, ...waiting]);
    });
    const after = await spentOf(engine(), account);
    browser.script.probe = undefined;
    const used = Object.fromEntries(Object.entries(after).flatMap(([key, spent]) => (spent === before[key] ? [] : [[key, Number(spent) - Number(before[key])]])));
    await repaired();
    expect({ cut, used, again: await write(), sent: browser.scripted.site.mutations() }).toEqual({
      cut: { value: ["AccountCheckpoint", "AccountCheckpoint", "AccountCheckpoint"], requests: ["GET /session"], starts: 0 },
      used: { "class read": 1, "route api": 1, day: 1 },
      again: expect.objectContaining({ result: { id: "c-1-m2" } }),
      sent: 1,
    });
  });

  test("a write that is handed over and waits for its last probe sends nothing, and the same write is sent once after a repair", async () => {
    const { browser, call, repaired, during } = await worldOf("handed");
    const write = () => call("send_message", { conversation: "c-1", text: "hello" }, "i-1");
    const third = gate();
    let probes = 0;
    browser.script.probe = Effect.suspend(() => {
      probes += 1;
      if (probes === 3) return Effect.as(third.wait, undefined);
      return Effect.succeed(probes === 4 ? checked : undefined);
    });
    const cut = await during(async () => {
      const writing = write();
      await third.reached;
      const reading = call("whoami");
      await Bun.sleep(300);
      third.open();
      return [await writing, await reading];
    });
    browser.script.probe = undefined;
    const sent = browser.scripted.site.mutations();
    await repaired();
    expect({ answers: cut.value, probes: cut.requests.filter(isSession).length, sent, again: await write(), after: browser.scripted.site.mutations() }).toEqual({
      answers: ["AccountCheckpoint", "AccountCheckpoint"],
      probes: 4,
      sent: 0,
      again: expect.objectContaining({ result: { id: "c-1-m2" } }),
      after: 1,
    });
  });

  test("a probe that began before a repair and answers after it marks nothing", async () => {
    const { browser, call, repaired, stateOf } = await worldOf("late");
    const held = gated(browser, [signedOut]);
    const old = call("whoami");
    await held.reached;
    browser.endsChrome();
    const end = await repaired();
    held.open();
    await old;
    expect({ end: "state" in end ? end.state : end.error, state: await stateOf(), next: await call("whoami") }).toEqual({ end: "connected", state: "active", next: ann });
  });

  test("a call that began before a repair ends with SessionChanged, and does not learn of a mark that came after it", async () => {
    const { browser, call, assistant, repaired, stateOf } = await worldOf("earlier");
    const outcome = await assistant();
    const held = gated(browser, [undefined]);
    const old = call("get_conversation", { id: "c-1" });
    await held.reached;
    browser.endsChrome();
    await repaired();
    browser.script.probe = Effect.succeed(signedOut);
    const later = await outcome("whoami", {});
    const state = await stateOf();
    held.open();
    expect({ later, state, old: await old }).toEqual({ later: "SignedOut", state: "signedOut", old: "SessionChanged" });
  });
});

test("a check or a login page that the Chrome of a replaced recipe sees after the change marks nothing, and one that differs in a text alone still marks", async () => {
  const other = { checkpoint: siteRecipeWith({ ...guards, "auth.checkpoint": [{ location: "/checkpoint/other" }] }), signedOut: siteRecipeWith({ ...guards, "auth.signedOut": [{ location: "/sign-in" }] }), errors: siteRecipeWith({ ...guards, "auth.errors": [{ status: 403, error: "RequestDenied" }] }), text: siteRecipeWith({ ...guards, name: "Another name" }) };
  const states: Record<string, unknown> = {};
  for (const [part, next] of Object.entries(other))
    for (const [mark, answer] of Object.entries(signs)) {
      const { browser, call, install, stateOf } = await worldOf(`replaced-${part}-${mark}`);
      const held = gated(browser, [answer]);
      const calling = call("whoami");
      await held.reached;
      install(next);
      held.open();
      await calling;
      states[`${part} ${mark}`] = await stateOf();
    }
  expect(states).toEqual({
    ...Object.fromEntries(["checkpoint", "signedOut", "errors"].flatMap((part) => Object.keys(signs).map((mark) => [`${part} ${mark}`, "active"]))),
    "text AccountCheckpoint": "checkpoint",
    "text SignedOut": "signedOut",
  });
});

describe("a repair of an account at a security check", () => {
  test("opens its window with no request before it, and ends with the check while the site still shows it", async () => {
    const { browser, account, engine, probed, during, showing, stateOf } = await worldOf("window");
    await probed(checked);
    const opened = await during(async () => {
      const attempt = await engine().start({ account });
      await engine().waits(attempt);
      return attempt;
    });
    const end = await showing(checked, async () => {
      browser.scripted.closes();
      return engine().ends(opened.value);
    });
    expect({ requests: opened.requests, windows: browser.scripted.windows.length, end, state: await stateOf() }).toEqual({ requests: [], windows: 2, end: { error: "AccountCheckpoint" }, state: "checkpoint" });
  });

  test("ends with a 999 after the window, and that origin gets no second request", async () => {
    const { browser, account, engine, probed, during, showing } = await worldOf("refused");
    await probed(checked);
    const attempt = await engine().start({ account });
    await engine().waits(attempt);
    const end = await during(() =>
      showing({ status: 999 }, async () => {
        browser.scripted.closes();
        return engine().ends(attempt);
      }),
    );
    expect({ end: end.value, probes: end.requests.filter(isSession).length }).toEqual({ end: { error: "Cooldown" }, probes: 1 });
  });
});

describe("a check beside the sign-in window", () => {
  const repairing = async (label: string, recipe?: CompiledRecipe) => {
    const world = await worldOf(label, recipe);
    const { account, engine, showing } = world;
    const attempt = await showing(needsCookie, async () => {
      const started = await engine().start({ account });
      await engine().waits(started);
      return started;
    });
    return { ...world, attempt, finish: async () => Reflect.get(await engine().follow(attempt), "finish") };
  };

  test.each([
    ["a 403", { status: 403 }, "RequestDenied", undefined, ann],
    ["a 999", { status: 999 }, "Cooldown", 60, "Cooldown"],
    ["a 429", { status: 429, headers: { "retry-after": "600" } }, "Cooldown", 10, "Cooldown"],
  ] as const)("that gets %s is the last request of the attempt: the person closes the window, and the attempt ends with that error", async (_, answer, error, minutes, next) => {
    const { browser, engine, attempt, finish, during, call, showing } = await repairing("beside-refused", siteRecipeWith({ ...guards, "auth.errors": [{ status: 401, error: "SignedOut" }, { status: 403, error: "RequestDenied" }] }));
    const seen = await during(() =>
      showing(answer, async () => {
        const before = await finish();
        browser.scripted.goes("/home");
        const asked = await until(async () => (await finish()) === "close_window");
        browser.scripted.goes("/news");
        await Bun.sleep(1_500);
        browser.scripted.closes();
        return { before, asked, end: await engine().ends(attempt) };
      }),
    );
    const last: unknown = JSON.parse(engine().replies.at(-1) ?? "{}");
    const time = Date.parse(String(Reflect.get(Object(last), "until")));
    expect({ seen, minutes: Number.isNaN(time) ? undefined : Math.round((time - start) / 60_000), next: await call("whoami") }).toEqual({
      seen: { value: { before: "automatic", asked: true, end: { error } }, requests: ["GET /session"], starts: 0 },
      minutes,
      next,
    });
  });

  test("that gets a 401 three times within two minutes marks nothing, and the 401 before the window stays the first", async () => {
    const { root, browser, account, engine, attempt, at, during, showing, stateOf } = await repairing("beside-unauthorized", siteRecipeWith({}));
    const firstOf = async () => Reflect.get(Object((await inRegistry(root, (registry) => registry.known)).find((row) => row.account === account)?.held), "unauthorizedAt");
    const before = await firstOf();
    const { requests } = await during(() =>
      showing(unauthorized, async () => {
        for (const [index, seconds] of [0, 61, 122].entries()) {
          at(seconds);
          const asked = browser.requests().length;
          browser.scripted.goes(`/step/${index}`);
          await until(async () => browser.requests().length > asked);
        }
        await engine().cancel(attempt);
      }),
    );
    expect({ requests, state: await stateOf(), first: [before, await firstOf()] }).toEqual({ requests: ["GET /session", "GET /session", "GET /session"], state: "active", first: [expect.any(Number), before] });
  });

  test.each([
    ["a cancel", async (engine: ConnectEngine, attempt: string) => engine.cancel(attempt), { state: "cancelled", by: "caller" }, 0],
    ["a click on the cross", async (engine: ConnectEngine, attempt: string, browser: ProbedBrowser) => (browser.scripted.closes(), engine.ends(attempt)), { state: "connected", account: expect.any(String) }, 1],
    ["the stop of the engine", async (engine: ConnectEngine) => (await engine.stop(), "stopped"), "stopped", 0],
  ] as const)("ends with its window at %s, and sends nothing later", async (_, ends, end, requests) => {
    const { browser, engine, attempt, during } = await repairing("beside-ended", siteRecipeWith({}));
    const held = gated(browser, [undefined]);
    const seen = await during(async () => {
      browser.scripted.goes("/home");
      await held.reached;
      const ended = await ends(engine(), attempt, browser);
      await until(async () => browser.scripted.openWindows() === 0);
      held.open();
      await Bun.sleep(300);
      return ended;
    });
    expect({ end: seen.value, requests: seen.requests.filter(isSession).length }).toEqual({ end: end === "stopped" ? end : { ...end, attempt }, requests });
  });
});
