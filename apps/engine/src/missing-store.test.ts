import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { DateTime, Effect, Option, Result } from "effect";
import { connectedAs, type ConnectOptions, connectEngineAt, scriptedBrowser } from "../test/connect-engine.ts";
import { scratch } from "../test/harness.ts";
import { actionOver, enrolled, fixtureSite, integration, json, lockStore, platformAt, runDaemon, scriptedLease, shifted, type Special, testEndpoint } from "../test/platform-engine.ts";
import { enrolmentWith, inRegistry, joinedIn } from "../test/registered-accounts.ts";
import { registryFile } from "./account-registry.ts";
import { mirrorLayout } from "./mirror-layout.ts";
import { journalFile, settingsFile } from "./platform.ts";

const stopping: Array<() => Promise<unknown>> = [];

afterEach(async () => {
  for (const stop of stopping.splice(0).reverse()) await stop();
});

const stores = ["accounts", "journal", "settings"] as const;

type Store = (typeof stores)[number];

const fileOf = (root: string, store: Store) => ({ accounts: mirrorLayout(root).fence, journal: journalFile(root), settings: settingsFile(root) })[store];

const asideOf = (file: string) => `${file}.aside`;

const lose = (root: string, store: Store) => fs.renameSync(fileOf(root, store), asideOf(fileOf(root, store)));

const besides = (root: string, store: Store) => fs.readdirSync(path.dirname(fileOf(root, store))).filter((name) => name.startsWith(path.basename(fileOf(root, store))));

const openFilesMove = process.platform !== "win32";

const times = openFilesMove ? (["at the start", "while the engine runs"] as const) : (["at the start"] as const);

const missing = (store: Store) => ({ _tag: "StoreMissing", store }) as const;

const answering = (target: Parameters<typeof actionOver>[0]) => async (name: string, input: object): Promise<unknown> => {
  const answer = await actionOver(target, name, input);
  return Result.isSuccess(answer) ? answer.success : answer.failure;
};

const signInEngine = async (root: string, options: ConnectOptions = {}, special?: Special) => {
  const browser = scriptedBrowser(root, special);
  const engine = await connectEngineAt(root, browser, options);
  stopping.push(engine.stop);
  const signIn = async (target: { readonly integration: string } | { readonly account: string }) => {
    const reply = await engine.send(target);
    const end = "attempt" in reply ? await engine.ends(reply.attempt) : reply;
    return "error" in end ? end.error : end.state;
  };
  return { ...engine, browser, signIn, ask: answering(engine.target), asked: () => ({ requests: browser.site.requests(), windows: browser.windows.length, people: browser.asked.length }) };
};

type SignInEngine = Awaited<ReturnType<typeof signInEngine>>;

const send = (account: string, intentId: string, text = "hi") => ({ tool: "send_message", account, input: { conversation: "c-1", text }, intentId });

const conversation = (account: string) => ({ tool: "get_conversation", account, input: { id: "c-1" } });

const states = {
  connected: async () => undefined,
  paused: ({ ask }: SignInEngine, account: string) => ask("account pause", { account }),
  disconnected: ({ ask }: SignInEngine, account: string) => ask("account disconnect", { account }),
  deleted: async ({ ask }: SignInEngine, account: string) => {
    await ask("account disconnect", { account });
    await ask("account delete-data", { account, classes: ["mirror", "browser"] });
  },
} as const;

type State = keyof typeof states;

const worlds = new Map<State, Promise<{ readonly root: string; readonly account: string }>>();

const madeWorld = async (state: State) => {
  const root = scratch("missing-template");
  const engine = await signInEngine(root);
  const account = await connectedAs(engine, engine.browser, "ann");
  await engine.ask("tool call", send(account, "i-1"));
  await engine.ask("tool call", conversation(account));
  await states[state](engine, account);
  await engine.stop();
  return { root, account };
};

const worldOf = async (state: State) => {
  const made = worlds.get(state) ?? madeWorld(state);
  worlds.set(state, made);
  const { root: template, account } = await made;
  const root = scratch("missing");
  fs.cpSync(template, root, { recursive: true });
  return { root, account };
};

const tagIn = (answer: unknown) => (typeof answer === "object" && answer !== null && "_tag" in answer ? `${answer._tag}${"store" in answer ? ` ${answer.store}` : ""}` : "answered");

const everything = async (engine: SignInEngine, account: string) => {
  const asked = async (name: string, input: object) => tagIn(await engine.ask(name, input));
  return {
    message: await asked("tool call", send(account, "i-2", "again")),
    read: await asked("tool call", { tool: "whoami", account, input: {} }),
    "limit set": await asked("limit set", { account, key: "day", limit: 50, expectedRevision: "r" }),
    "schedule set": await asked("schedule set", { account, rules: [], expectedRevision: "r" }),
    "attempt show": await asked("attempt show", { tool: "send_message", account, intentId: "i-1" }),
    "attempt list": await asked("attempt list", { tool: "send_message", account }),
    "sign-in": await engine.signIn({ integration }),
    repair: await engine.signIn({ account }),
  };
};

const cleaned = ({ ask }: SignInEngine) => ask("storage reclaim", { selections: [`${"A".repeat(22)}.${"A".repeat(22)}`] });

const nothing = { requests: [], windows: 0, people: 0 };

const usesOf = (store: Store, state: State) => {
  const locks = `StoreMissing ${store}`;
  const [journal, settings] = [store === "journal" ? locks : "answered", store === "settings" ? locks : "SettingsConflict"];
  const connected = state === "connected" || state === "paused";
  const call = connected ? (state === "paused" && store === "settings" ? "AccountPaused" : locks) : state === "disconnected" ? "AccountDisconnected" : "GrantDenied";
  return {
    message: call,
    read: call,
    "limit set": connected ? settings : "InputInvalid",
    "schedule set": connected ? settings : "InputInvalid",
    "attempt show": journal,
    "attempt list": journal,
    "sign-in": connected ? "AccountLimitReached" : "StoreMissing",
    repair: state === "deleted" ? "InputInvalid" : "StoreMissing",
  };
};

describe("a store that is missing beside an account", () => {
  const cases = stores.flatMap((store) => (Object.keys(states) as ReadonlyArray<State>).flatMap((state) => times.map((when) => [store, state, when] as const)));

  test.each(cases)("%s, beside a %s account, gone %s: each call that needs it says so, nothing reaches the site, and no file comes in its place", async (store, state, when) => {
    const { root, account } = await worldOf(state);
    if (when === "at the start") lose(root, store);
    const engine = await signInEngine(root);
    if (when === "while the engine runs") lose(root, store);
    const left = besides(root, store);
    const answers = await everything(engine, account);
    await cleaned(engine);
    const again = await everything(engine, account);
    const during = { asked: engine.asked(), files: besides(root, store) };
    await engine.stop();
    const next = await signInEngine(root);
    const restarted = await everything(next, account);
    expect({ answers, again, during, restarted, asked: next.asked(), there: fs.existsSync(fileOf(root, store)) }).toEqual({
      answers: usesOf(store, state),
      again: answers,
      during: { asked: nothing, files: left },
      restarted: answers,
      asked: nothing,
      there: false,
    });
  }, 60_000);

  test.each(stores)("%s, beside a list of accounts that cannot be read: nothing works and no file comes in its place", async (store) => {
    const { root, account } = await worldOf("connected");
    fs.writeFileSync(registryFile(root), "no database");
    lose(root, store);
    const engine = await signInEngine(root);
    const answers = await everything(engine, account);
    await cleaned(engine);
    expect({ answered: Object.entries(answers).filter(([, answer]) => answer === "answered"), asked: engine.asked(), there: fs.existsSync(fileOf(root, store)) }).toEqual({ answered: [], asked: nothing, there: false });
  });

  test("a stored answer still comes without the settings store, and not without the journal", async () => {
    const answers = [];
    for (const store of ["settings", "journal"] as const) {
      const { root, account } = await worldOf("connected");
      lose(root, store);
      const { ask } = await signInEngine(root);
      answers.push(await ask("tool call", conversation(account)));
    }
    expect(answers).toEqual([expect.objectContaining({ observation: expect.objectContaining({ source: "mirror" }) }), missing("journal")]);
  });
});

test("a device without an account gets its stores from the first sign-in and none from the start", async () => {
  const root = scratch("first-sign-in");
  const there = () => stores.filter((store) => fs.existsSync(fileOf(root, store)));
  const engine = await signInEngine(root);
  const started = there();
  await engine.ask("storage show", {});
  await engine.ask("account list", {});
  const looked = there();
  await connectedAs(engine, engine.browser, "ann");
  expect({ started, looked, signedIn: there() }).toEqual({ started: [], looked: [], signedIn: [...stores] });
});

test("a sign-in creates no journal beside a list of accounts from an old backup, because the register still knows the account", async () => {
  const root = scratch("missing");
  await (await signInEngine(root)).stop();
  const backup = `${registryFile(root)}.backup`;
  fs.copyFileSync(registryFile(root), backup);
  const engine = await signInEngine(root);
  await connectedAs(engine, engine.browser, "ann");
  await engine.stop();
  for (const side of ["-wal", "-shm"]) fs.rmSync(`${registryFile(root)}${side}`, { force: true });
  fs.renameSync(backup, registryFile(root));
  lose(root, "journal");
  const restored = await signInEngine(root);
  const signIn = await restored.signIn({ integration });
  await restored.stop();
  expect({ signIn, there: fs.existsSync(fileOf(root, "journal")) }).toEqual({ signIn: "StoreMissing", there: false });
});

describe("a store whose file comes back", () => {
  const back = { moved: (aside: string, file: string) => fs.renameSync(aside, file), copied: (aside: string, file: string) => fs.copyFileSync(aside, file) } as const;

  const cases = stores.flatMap((store) => [...times.map((when) => [store, when, "moved"] as const), [store, "at the start", "copied"] as const]);

  test.each(cases)("%s, gone %s and %s back, works without a restart, and the message leaves once", async (store, when, how) => {
    const { root, account } = await worldOf("connected");
    if (when === "at the start") lose(root, store);
    const engine = await signInEngine(root);
    if (when === "while the engine runs") lose(root, store);
    const again = () => engine.ask("tool call", send(account, "i-1"));
    const gone = await again();
    back[how](asideOf(fileOf(root, store)), fileOf(root, store));
    const answers = [await again(), await again(), tagIn(await engine.ask("tool call", { tool: "whoami", account, input: {} }))];
    const receipt = { result: { duplicateOf: expect.any(String), outcome: "committed" } };
    expect({ gone, answers, messages: engine.browser.site.mutations() }).toEqual({ gone: missing(store), answers: [receipt, receipt, "answered"], messages: 0 });
  });

  test.skipIf(!openFilesMove)("the journal, gone while the engine runs and copied back, sends nothing until the restart, and then knows the message", async () => {
    const { root, account } = await worldOf("connected");
    const engine = await signInEngine(root);
    const first = tagIn(await engine.ask("tool call", send(account, "i-2", "again")));
    lose(root, "journal");
    fs.copyFileSync(asideOf(journalFile(root)), journalFile(root));
    const copied = await engine.ask("tool call", send(account, "i-2", "again"));
    await engine.stop();
    const next = await signInEngine(root);
    const restarted = await next.ask("tool call", send(account, "i-2", "again"));
    expect({ first, copied, restarted, messages: [engine.browser.site.mutations(), next.browser.site.mutations()] }).toEqual({
      first: "answered",
      copied: { _tag: "StoreLocked" },
      restarted: { result: { duplicateOf: expect.any(String), outcome: "committed" } },
      messages: [1, 0],
    });
  });
});

describe("the deletion of an account whose store is missing", () => {
  test.each(["journal", "settings"] as const)("%s: goes on, leaves its row in the list, and a new sign-in still finds the store missing", async (store) => {
    const { root, account } = await worldOf("disconnected");
    lose(root, store);
    const engine = await signInEngine(root);
    const deleted = await engine.ask("account delete-data", { account, classes: ["mirror", "browser"] });
    const signIn = await engine.signIn({ integration });
    await engine.stop();
    const rows = await inRegistry(root, ({ known }) => known);
    expect({ deleted, signIn, rows: rows.map((row) => [row.account, row.held?._tag]), there: fs.existsSync(fileOf(root, store)) }).toEqual({ deleted: expect.objectContaining({ account, state: "erased" }), signIn: "StoreMissing", rows: [[account, "Erased"]], there: false });
  });
});

const renewed = (store: Store) => ({ store });

const renewing = async (root: string, store: Store, options: ConnectOptions = {}) => {
  const engine = await signInEngine(root, options);
  const answer = await engine.ask("storage renew", renewed(store));
  await engine.stop();
  return answer;
};

const hour = 3_600_000;

const atOf = (iso: string) => Date.parse(iso);

describe("storage renew", () => {
  test("without a store names each missing file with what a new one loses and until when the limits are used up, and changes nothing", async () => {
    const { root, account } = await worldOf("connected");
    for (const store of stores) lose(root, store);
    const { clock, at } = shifted();
    at("2026-12-09T10:00:00.000Z");
    const { ask } = await signInEngine(root, { clock });
    const answer = await ask("storage renew", {});
    const until = (name: string) => expect.objectContaining({ account, integration, key: "class", name });
    expect({ answer, there: stores.filter((store) => fs.existsSync(fileOf(root, store))) }).toEqual({
      answer: {
        renewed: null,
        missing: [
          { store: "journal", file: fileOf(root, "journal"), restartFirst: false, lost: ["sent_record", "used_limits", "site_waits", "repeat_guard", "stored_answers"] },
          { store: "settings", file: fileOf(root, "settings"), restartFirst: false, lost: ["own_limits", "working_times", "earlier_settings"] },
          { store: "accounts", file: fileOf(root, "accounts"), restartFirst: false, lost: ["sign_ins"] },
        ],
        usedLimits: [until("read"), until("message"), expect.objectContaining({ account, integration, key: "day", name: null })],
      },
      there: [],
    });
  });

  test("leaves a file that is there byte for byte, and refuses the register", async () => {
    const { root } = await worldOf("connected");
    const bytes = () => stores.map((store) => Bun.hash(fs.readFileSync(fileOf(root, store))));
    const before = bytes();
    lose(root, "accounts");
    const engine = await signInEngine(root);
    const answers = [];
    for (const store of ["accounts", "journal", "settings"] as const) answers.push(tagIn(await engine.ask("storage renew", renewed(store))));
    const register = fs.existsSync(fileOf(root, "accounts"));
    await engine.stop();
    fs.renameSync(asideOf(fileOf(root, "accounts")), fileOf(root, "accounts"));
    expect({ answers, register, same: Bun.deepEquals(bytes(), before) }).toEqual({ answers: ["InputInvalid", "InputInvalid", "InputInvalid"], register: false, same: true });
  });

  test.skipIf(!openFilesMove)("creates no journal for one that went missing while the engine ran, and the same intent sends nothing until the restart, the renewal and the reset of the limits", async () => {
    const { root, account } = await worldOf("connected");
    const engine = await signInEngine(root);
    await engine.ask("tool call", send(account, "i-2", "again"));
    lose(root, "journal");
    const refused = await engine.ask("storage renew", renewed("journal"));
    const there = fs.existsSync(journalFile(root));
    const running = await engine.ask("tool call", send(account, "i-2", "again"));
    await engine.stop();
    const next = await signInEngine(root);
    const restarted = await next.ask("tool call", send(account, "i-2", "again"));
    const done = await next.ask("storage renew", renewed("journal"));
    const after = await next.ask("tool call", send(account, "i-2", "again"));
    expect({ refused, there, running, restarted, done, after: tagIn(after), messages: [engine.browser.site.mutations(), next.browser.site.mutations()] }).toEqual({
      refused: expect.objectContaining({ _tag: "InputInvalid", paths: ["/store"] }),
      there: false,
      running: missing("journal"),
      restarted: missing("journal"),
      done: expect.objectContaining({ renewed: "journal", missing: [] }),
      after: "RateLimited",
      messages: [1, 0],
    });
  });

  test("tells an assistant since when writes are known, so a write with an unknown end from before it does not pass for one that was never sent", async () => {
    const { root, account } = await worldOf("connected");
    const { clock, at } = shifted();
    const write = { tool: "send_message", account };
    const sinceIn = (answer: unknown) => Option.match(Option.fromNullishOr(Object(answer).journalSince), { onNone: () => "always", onSome: (since: DateTime.Utc) => DateTime.formatIso(since).slice(0, 16) });
    const known = async ({ ask }: SignInEngine) => {
      const [sent, unused, listed] = [await ask("attempt show", { ...write, intentId: "i-2" }), await ask("attempt show", { ...write, intentId: "i-9" }), await ask("attempt list", write)];
      return { sent: [Object(sent).state, sinceIn(sent)], unused: [Object(unused).state, sinceIn(unused)], listed: [Object(listed).attempts.length, sinceIn(listed)] };
    };
    at("2027-01-12T10:00:00.000Z");
    const engine = await signInEngine(root, { clock }, ({ operation }) => (operation === "sendMessage" ? json(202, { status: "accepted" }) : undefined));
    const end = tagIn(await engine.ask("tool call", send(account, "i-2", "again")));
    const before = await known(engine);
    await engine.stop();
    lose(root, "journal");
    const next = await signInEngine(root, { clock });
    at("2027-01-12T11:00:00.000Z");
    await next.ask("storage renew", renewed("journal"));
    expect({ end, messages: engine.browser.site.mutations(), before, after: await known(next) }).toEqual({
      end: "OutcomeUnknown",
      messages: 1,
      before: { sent: ["maybe_committed", "always"], unused: ["absent", "always"], listed: [2, "always"] },
      after: { sent: ["absent", "2027-01-12T11:00"], unused: ["absent", "2027-01-12T11:00"], listed: [0, "2027-01-12T11:00"] },
    });
  });

  test("keeps the log that the lost journal left, under the name that the lost file needs beside it", async () => {
    const { root } = await worldOf("connected");
    lose(root, "journal");
    fs.writeFileSync(`${journalFile(root)}-wal`, "the log of the lost journal");
    await renewing(root, "journal");
    const kept = besides(root, "journal").filter((name) => /^dispatch\.sqlite\.lost-\d+-wal$/u.test(name));
    expect(kept.map((name) => fs.readFileSync(path.join(path.dirname(journalFile(root)), name), "utf8"))).toEqual(["the log of the lost journal"]);
  });

  test("brings the settings store back with the limits of the integration", async () => {
    const { root, account } = await worldOf("connected");
    lose(root, "settings");
    const engine = await signInEngine(root);
    const answer = await engine.ask("storage renew", renewed("settings"));
    expect({ answer, message: tagIn(await engine.ask("tool call", send(account, "i-2", "again"))), limits: tagIn(await engine.ask("limit show", { account })) }).toEqual({ answer: { renewed: "settings", missing: [], usedLimits: [] }, message: "answered", limits: "answered" });
  });
});

const steps = async (engine: SignInEngine, move: (iso: string) => void, account: string, name: "message" | "read") => {
  const waits: Array<string> = [];
  for (let step = 0; step < 6; step += 1) {
    const answer = await engine.ask("tool call", name === "message" ? send(account, "i-1") : { tool: "whoami", account, input: {} });
    if (tagIn(answer) !== "RateLimited") return { waits, end: tagIn(answer) };
    const until = DateTime.formatIso(Object(answer).until);
    waits.push(until);
    move(until);
  }
  return { waits, end: "never" };
};

const limitsOf = async ({ ask }: SignInEngine, account: string) => {
  const { limits } = Object(await ask("limit show", { account }));
  return limits.map(({ name, spent, remaining, spentReason }: Record<string, unknown>) => [name, spent, remaining, spentReason]);
};

const utcOnly = new Intl.DateTimeFormat().resolvedOptions().timeZone === "UTC" || new Intl.DateTimeFormat().resolvedOptions().timeZone === "Etc/UTC";

describe("the limits after the renewal of the journal", () => {
  test.skipIf(!utcOnly)("are used up for every account until each window that began before it ends, and nothing leaves until then", async () => {
    const { root, account } = await worldOf("connected");
    lose(root, "journal");
    const { clock, at } = shifted();
    at("2026-12-09T10:00:00.000Z");
    const engine = await signInEngine(root, { clock });
    await engine.ask("storage renew", renewed("journal"));
    const shown = await limitsOf(engine, account);
    const read = await steps(engine, at, account, "read");
    const byDay = [engine.browser.site.requests(), await limitsOf(engine, account)];
    const message = await steps(engine, at, account, "message");
    expect({ shown, read: read.end, reads: read.waits.map((wait) => wait.slice(0, 16)), byDay, message: message.end, messages: message.waits.map((wait) => wait.slice(0, 16)), sent: engine.browser.site.mutations() }).toEqual({
      shown: [["read", 500, 0, "journal_renewed"], ["message", 20, 0, "journal_renewed"], ["api", 0, 30, undefined], ["send", 0, 30, undefined], [null, 2000, 0, "journal_renewed"]],
      read: "answered",
      reads: ["2026-12-10T00:00"],
      byDay: [["session"], [["read", 1, 499, undefined], ["message", 20, 0, "journal_renewed"], ["api", 1, 29, undefined], ["send", 0, 30, undefined], [null, 1, 1999, undefined]]],
      message: "answered",
      messages: ["2026-12-14T00:00"],
      sent: 1,
    });
  });

  test("10 minutes before midnight stay used up for an hour", async () => {
    const { root, account } = await worldOf("connected");
    lose(root, "journal");
    const { clock, at } = shifted();
    const start = atOf("2026-12-13T23:50:00.000Z");
    at(new Date(start).toISOString());
    const engine = await signInEngine(root, { clock });
    await engine.ask("storage renew", renewed("journal"));
    at(new Date(start + hour - 60_000).toISOString());
    const calls = [["tool call", { tool: "whoami", account, input: {} }], ["tool call", send(account, "i-2")]] as const;
    const early = [];
    for (const [name, input] of calls) early.push(Object(await engine.ask(name, input)));
    const before = engine.browser.site.requests();
    at(new Date(start + hour + 60_000).toISOString());
    const later = [];
    for (const [name, input] of calls) later.push(tagIn(await engine.ask(name, input)));
    const minutes = early.map(({ _tag, until }) => [_tag, Math.floor((DateTime.toEpochMillis(until) - start) / 60_000)]);
    expect({ minutes, before, later }).toEqual({ minutes: [["RateLimited", 60], ["RateLimited", 60]], before: [], later: ["answered", "answered"] });
  });

  test("hold for a person whose account was deleted before and who signs in again", async () => {
    const { root } = await worldOf("deleted");
    lose(root, "journal");
    const engine = await signInEngine(root);
    await engine.ask("storage renew", renewed("journal"));
    const account = await connectedAs(engine, engine.browser, "ann");
    const answers = [tagIn(await engine.ask("tool call", send(account, "i-1"))), tagIn(await engine.ask("tool call", { tool: "whoami", account, input: {} }))];
    expect({ answers, requests: engine.browser.site.requests() }).toEqual({ answers: ["RateLimited", "RateLimited"], requests: [] });
  });

  test("hold for an account whose integration was not there at the renewal, and under a limit that is raised afterwards", async () => {
    const { root, account } = await worldOf("connected");
    lose(root, "journal");
    const without = await renewing(root, "journal", { recipes: new Map() });
    const engine = await signInEngine(root);
    const { limits } = Object(await engine.ask("limit show", { account }));
    const { configured } = limits.find(({ name }: { readonly name: string | null }) => name === "message");
    const raised = tagIn(await engine.ask("limit set", { account, key: "class", name: "message", limit: 50, expectedRevision: configured.revision }));
    const answer = tagIn(await engine.ask("tool call", send(account, "i-2")));
    expect({ without, raised, answer, requests: engine.browser.site.requests() }).toEqual({ without: { renewed: "journal", missing: [], usedLimits: [] }, raised: "answered", answer: "RateLimited", requests: [] });
  });

  const child = path.join(import.meta.dir, "..", "test", "mirror-start-child.ts");

  test.each([["commit", false], ["close", false], ["open", true]] as const)("hold when the engine is killed at the %s of the new journal", async (point, there) => {
    const { root, account } = await worldOf("connected");
    lose(root, "journal");
    const spawned = Bun.spawn([process.execPath, child, root, "renew", "a", `journal-${point}`], { stdout: "pipe", stderr: "pipe" });
    const [stdout] = await Promise.all([new Response(spawned.stdout).text(), spawned.exited]);
    const made = fs.existsSync(journalFile(root));
    const engine = await signInEngine(root);
    const answer = tagIn(await engine.ask("tool call", send(account, "i-1")));
    const renewal = there ? undefined : tagIn(await engine.ask("storage renew", renewed("journal")));
    const later = tagIn(await engine.ask("tool call", send(account, "i-1")));
    expect({ stopped: stdout.trim().split("\n").at(-1), made, answer, renewal, later, requests: engine.browser.site.requests() }).toEqual({
      stopped: `killed-after-journal-${point}`,
      made: there,
      answer: there ? "RateLimited" : "StoreMissing journal",
      renewal: there ? undefined : "answered",
      later: "RateLimited",
      requests: [],
    });
  });
});

test("an answer that was stored before the renewal of the journal does not come back, for the account of a later message and for another one", async () => {
  const root = scratch("renewed-answers");
  const [named = "", other = ""] = await joinedIn(root, 2);
  const started = async () => {
    const site = fixtureSite();
    const target = testEndpoint(scratch("renewed-endpoint"));
    const daemon = runDaemon(platformAt(root).place, target, undefined, enrolmentWith(scriptedLease(() => Effect.succeed(site.executor)).lease));
    await daemon.announced;
    let stopped: Promise<unknown> | undefined;
    const stop = () => (stopped ??= daemon.stop());
    stopping.push(stop);
    return { site, stop, ask: answering(target) };
  };
  const first = await started();
  for (const account of [named, other]) await first.ask("tool call", conversation(account));
  const release = lockStore(root, named);
  const sent = tagIn(await first.ask("tool call", send(named, "i-1")));
  release();
  await first.stop();
  fs.rmSync(journalFile(root));
  const next = await started();
  await next.ask("storage renew", renewed("journal"));
  const answers = [];
  for (const account of [named, other]) answers.push(tagIn(await next.ask("tool call", conversation(account))));
  expect({ sent, answers, requests: next.site.requests() }).toEqual({ sent: "answered", answers: ["RateLimited", "RateLimited"], requests: [] });
}, 60_000);
