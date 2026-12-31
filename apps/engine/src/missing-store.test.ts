import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { type CredentialRef, Credentials, found, type Keyring, type Lookup, ready, unavailable } from "@ownmcp.dev/mirror/credential";
import { DateTime, Effect, Option, Result } from "effect";
import { connectedAs, type ConnectOptions, connectEngineAt, scriptedBrowser } from "../test/connect-engine.ts";
import { type Disk, onDisk } from "../test/full-disk.ts";
import { scratch } from "../test/harness.ts";
import { fileCredentials, keyFile, nativeCarrier } from "../test/mirror-start.ts";
import { actionOver, enrolled, fixtureSite, integration, json, lockStore, platformAt, runDaemon, scriptedLease, shifted, type Special, testEndpoint } from "../test/platform-engine.ts";
import { enrolmentWith, gate, inRegistry, joinedIn } from "../test/registered-accounts.ts";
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

const worlds = new Map<State, Promise<{ readonly root: string; readonly account: string; readonly asked: number }>>();

const templates = scratch("missing-templates");

const madeWorld = async (state: State) => {
  const root = path.join(templates, state);
  fs.mkdirSync(root, { mode: 0o700 });
  const engine = await signInEngine(root);
  const account = await connectedAs(engine, engine.browser, "ann");
  await engine.ask("tool call", send(account, "i-1"));
  const asked = Date.now();
  await engine.ask("tool call", conversation(account));
  await states[state](engine, account);
  await engine.stop();
  return { root, account, asked };
};

const copyOf = (template: string) => {
  const root = scratch("missing");
  fs.cpSync(template, root, { recursive: true });
  return root;
};

const worldOf = async (state: State) => {
  const made = worlds.get(state) ?? madeWorld(state);
  worlds.set(state, made);
  const { root, account, asked } = await made;
  return { root: copyOf(root), account, asked };
};

const stopped = (at: number) => {
  const nanos = BigInt(at) * 1_000_000n;
  return { ...shifted().clock, currentTimeMillisUnsafe: () => at, currentTimeMillis: Effect.succeed(at), currentTimeNanosUnsafe: () => nanos, currentTimeNanos: Effect.succeed(nanos) };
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
    "activity writes": await asked("activity writes", { account }),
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
    "activity writes": journal,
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
      const { root, account, asked } = await worldOf("connected");
      lose(root, store);
      const { ask } = await signInEngine(root, { clock: stopped(asked) });
      answers.push(await ask("tool call", conversation(account)));
    }
    expect(answers).toEqual([expect.objectContaining({ observation: expect.objectContaining({ source: "mirror" }) }), missing("journal")]);
  });
});

test("a device without an account gets its stores from the first sign-in and none from the start or a look at its writes", async () => {
  const root = scratch("first-sign-in");
  const there = () => stores.filter((store) => fs.existsSync(fileOf(root, store)));
  const engine = await signInEngine(root);
  const started = there();
  await engine.ask("storage show", {});
  await engine.ask("account list", {});
  const listed = await engine.ask("activity writes", {});
  const looked = there();
  await connectedAs(engine, engine.browser, "ann");
  expect({ started, listed, looked, signedIn: there() }).toEqual({ started: [], listed: { writes: [], cursor: null, registrations: [] }, looked: [], signedIn: [...stores] });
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
    const until = (name: string, window: string) => expect.objectContaining({ account, integration, key: "class", name, label: name, window });
    expect({ answer, there: stores.filter((store) => fs.existsSync(fileOf(root, store))) }).toEqual({
      answer: {
        renewed: null,
        missing: [
          { store: "journal", state: "missing", file: fileOf(root, "journal"), restartFirst: false, canRenew: true, lost: ["sent_record", "used_limits", "site_waits", "repeat_guard", "stored_answers"] },
          { store: "settings", state: "missing", file: fileOf(root, "settings"), restartFirst: false, canRenew: true, lost: ["own_limits", "working_times", "earlier_settings"] },
          { store: "accounts", state: "missing", file: fileOf(root, "accounts"), restartFirst: false, canRenew: false, lost: ["sign_ins"] },
        ],
        usedLimits: [until("read", "utcDay"), until("message", "utcWeek"), expect.objectContaining({ account, integration, key: "day", name: null, label: null, window: "day" })],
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

  test("starts the writes of this device anew, and a cursor from before it is CursorExpired and not the end of the list", async () => {
    const { root, account } = await worldOf("connected");
    const engine = await signInEngine(root);
    await engine.ask("tool call", send(account, "i-2", "again"));
    const { cursor } = Object(await engine.ask("activity writes", { limit: 1 }));
    await engine.stop();
    lose(root, "journal");
    const next = await signInEngine(root);
    await next.ask("storage renew", renewed("journal"));
    expect({ cursor, stale: await next.ask("activity writes", { limit: 1, cursor }), fresh: await next.ask("activity writes", {}) }).toEqual({ cursor: expect.any(String), stale: { _tag: "CursorExpired" }, fresh: { writes: [], cursor: null, registrations: [], journalSince: expect.anything() } });
  });

  test("keeps the log that the lost journal left, under the name that the lost file needs beside it", async () => {
    const { root } = await worldOf("connected");
    lose(root, "journal");
    fs.writeFileSync(`${journalFile(root)}-wal`, "the log of the lost journal");
    await renewing(root, "journal");
    expect(asideFiles(root).map((name) => [/^dispatch\.sqlite\.\S+\.lost-wal$/u.test(name), fs.readFileSync(path.join(path.dirname(journalFile(root)), name), "utf8")])).toEqual([[true, "the log of the lost journal"]]);
  });

  test("brings the settings store back with the limits of the integration", async () => {
    const { root, account } = await worldOf("connected");
    lose(root, "settings");
    const engine = await signInEngine(root);
    const answer = await engine.ask("storage renew", renewed("settings"));
    expect({ answer, message: tagIn(await engine.ask("tool call", send(account, "i-2", "again"))), limits: tagIn(await engine.ask("limit show", { account })) }).toEqual({ answer: { renewed: "settings", missing: [], usedLimits: [] }, message: "answered", limits: "answered" });
  });
});

type Checked = "account_list" | Store;

const placeOf = (root: string, store: Checked) => (store === "account_list" ? registryFile(root) : fileOf(root, store));

const refs = { accounts: "fence", journal: "dispatch", settings: "settings" } as const;

const keyAt = (root: string, store: Store) => keyFile(root, { purpose: "journal", account: refs[store], generation: "0" });

const overwritten = (file: string, from: number, to?: number) => fs.writeFileSync(file, fs.readFileSync(file).fill(0x55, from, to));

const asideFiles = (root: string) => fs.readdirSync(path.dirname(journalFile(root))).filter((name) => name.includes(".lost")).toSorted();

const asideHashes = (root: string) => asideFiles(root).map((name) => Bun.hash(fs.readFileSync(path.join(path.dirname(journalFile(root)), name))));

const checked = async ({ ask }: SignInEngine) => Object(await ask("storage check", {})).stores;

const statesOf = async (engine: SignInEngine): Promise<Record<string, string>> =>
  Object.fromEntries((await checked(engine)).map(({ store, state, reason, restartFirst, canRenew }: Record<string, unknown>) => [store, [state, ...(reason === null ? [] : [reason]), ...(restartFirst === true ? ["restart"] : []), ...(canRenew === true ? ["renew"] : [])].join(" ")]));

const allReady = { journal: "ready", settings: "ready", accounts: "ready", account_list: "ready" };

const reasonIn = (answer: unknown) => (typeof answer === "object" && answer !== null && "_tag" in answer ? [answer._tag, "reason" in answer ? answer.reason : "store" in answer ? answer.store : ""].join(" ").trim() : "answered");

const keyService = (root: string) => {
  const base = fileCredentials(root);
  const script: { lookup: ((ref: CredentialRef) => Lookup | undefined) | undefined; keyring: Effect.Effect<Keyring> | undefined } = { lookup: undefined, keyring: undefined };
  const asked = { lookups: 0, keyring: 0 };
  const credentials = Credentials.of({
    ...base,
    lookup: (ref) =>
      Effect.suspend(() => {
        asked.lookups += 1;
        const told = script.lookup?.(ref);
        return told === undefined ? base.lookup(ref) : Effect.succeed(told);
      }),
    keyring: Effect.suspend(() => {
      asked.keyring += 1;
      return script.keyring ?? Effect.succeed(ready);
    }),
  });
  return { fixture: { credentials }, script, asked };
};

describe("storage check", () => {
  test("answers ready for each store without a question to the key service, and creates nothing on a device without an account", async () => {
    const { root } = await worldOf("connected");
    const service = keyService(root);
    const engine = await signInEngine(root, { fixture: service.fixture });
    const before = { ...service.asked };
    const states = await statesOf(engine);
    const renewedAt = (await checked(engine)).map(({ renewedAt }: Record<string, unknown>) => renewedAt);
    const empty = scratch("no-account");
    const fresh = await signInEngine(empty);
    const none = await statesOf(fresh);
    expect({ states, renewedAt, asked: service.asked, none, there: stores.filter((store) => fs.existsSync(fileOf(empty, store))) }).toEqual({ states: allReady, renewedAt: [null, null, null, null], asked: before, none: allReady, there: [] });
  });

  const losses = {
    "without its file": { lose: (root: string, store: Store) => lose(root, store), state: "missing", says: (store: Store) => `StoreMissing ${store}` },
    "without its key": { lose: (root: string, store: Store) => fs.rmSync(keyAt(root, store)), state: "key_missing", says: () => "StoreRefused key_missing" },
    "with another key": { lose: (root: string, store: Store) => fs.writeFileSync(keyAt(root, store), new Uint8Array(32).fill(8)), state: "unreadable", says: () => "StoreRefused unreadable" },
    "with a broken key": { lose: (root: string, store: Store) => fs.writeFileSync(keyAt(root, store), new Uint8Array(31).fill(8)), state: "key_malformed", says: () => "StoreRefused key_malformed" },
    "with a damaged first page": { lose: (root: string, store: Store) => overwritten(fileOf(root, store), 512, 4096), state: "unreadable", says: () => "StoreRefused unreadable" },
    "with damage behind the first page": { lose: (root: string, store: Store) => overwritten(fileOf(root, store), 4096), state: "unreadable", says: () => "StoreRefused unreadable" },
    "with an empty file": { lose: (root: string, store: Store) => fs.writeFileSync(fileOf(root, store), ""), state: "unreadable", says: () => "StoreRefused unreadable" },
  } as const;

  const needing = {
    journal: (account: string) => ["attempt list", { tool: "send_message", account }] as const,
    settings: (account: string) => ["schedule show", { account }] as const,
    accounts: () => ["storage show", {}] as const,
  };

  const cases = stores.flatMap((store) => (Object.keys(losses) as ReadonlyArray<keyof typeof losses>).map((loss) => [store, loss] as const));

  test.each(cases)("tells %s %s, the call that needs it says the same, and the file stays as it is", async (store, loss) => {
    const { root, account } = await worldOf("connected");
    const { lose: losing, state, says } = losses[loss];
    losing(root, store);
    const bytes = () => (fs.existsSync(fileOf(root, store)) ? Bun.hash(fs.readFileSync(fileOf(root, store))) : "none");
    const before = bytes();
    const engine = await signInEngine(root);
    const [name, input] = needing[store](account);
    const seen = { states: await statesOf(engine), said: reasonIn(await engine.ask(name, input)) };
    const canRenew = store !== "accounts" && loss !== "with a broken key";
    expect({ ...seen, bytes: bytes(), aside: asideFiles(root) }).toEqual({ states: { ...allReady, [store]: canRenew ? `${state} renew` : state }, said: says(store), bytes: before, aside: [] });
  });

  test.each([
    ["is gone", (file: string) => fs.renameSync(file, asideOf(file)), "missing", "StoreMissing account_list"],
    ["is damaged", (file: string) => fs.writeFileSync(file, "no list, ".repeat(400)), "unreadable", "StoreRefused unreadable"],
    ["is empty", (file: string) => fs.writeFileSync(file, ""), "unreadable", "StoreRefused unreadable"],
  ] as const)("tells a list of accounts that %s", async (_, losing, state, said) => {
    const { root } = await worldOf("connected");
    losing(registryFile(root));
    const engine = await signInEngine(root);
    expect({ states: await statesOf(engine), said: reasonIn(await engine.ask("account list", {})), renewal: tagIn(await engine.ask("storage renew", { store: "account_list" })) }).toEqual({ states: { ...allReady, account_list: state }, said, renewal: "InputInvalid" });
  });

  const madeNewer = (root: string, store: Checked) => {
    if (store === "account_list") {
      const list = new Database(registryFile(root));
      list.exec("PRAGMA user_version = 3");
      list.close();
      return;
    }
    const connection = nativeCarrier.openExisting(fileOf(root, store), new Uint8Array(fs.readFileSync(keyAt(root, store))));
    const statement = nativeCarrier.prepare(connection, "INSERT INTO effect_sql_migrations (migration_id, name) VALUES (99, 'newer')");
    nativeCarrier.run(statement, []);
    nativeCarrier.finalize(statement);
    nativeCarrier.close(connection);
  };

  test.each(["journal", "settings", "accounts", "account_list"] as const)("tells %s from a newer version, the call that needs it says the same, and nothing starts new", async (store) => {
    const { root, account } = await worldOf("connected");
    madeNewer(root, store);
    const before = Bun.hash(fs.readFileSync(placeOf(root, store)));
    const engine = await signInEngine(root);
    const [name, input] = store === "account_list" ? (["account list", {}] as const) : needing[store](account);
    const seen = { states: await statesOf(engine), said: reasonIn(await engine.ask(name, input)), renewal: reasonIn(await engine.ask("storage renew", { store })) };
    expect({ ...seen, aside: asideFiles(root), same: Bun.hash(fs.readFileSync(placeOf(root, store))) === before }).toEqual({
      states: { ...allReady, [store]: "unknown newer_version" },
      said: "StoreRefused newer_version",
      renewal: store === "journal" || store === "settings" ? "StoreRefused newer_version" : "InputInvalid",
      aside: [],
      same: true,
    });
  });

  test("still tells the newer version of a store while the key service is locked", async () => {
    const { root } = await worldOf("connected");
    madeNewer(root, "settings");
    const service = keyService(root);
    const engine = await signInEngine(root, { fixture: service.fixture });
    service.script.keyring = Effect.succeed(unavailable("DefaultLocked"));
    expect(await statesOf(engine)).toEqual({ ...allReady, settings: "locked newer_version" });
  });

  test("tells a full disk for each store that did not open on it, and opens all of them once there is space", async () => {
    const { root: template } = await worldOf("connected");
    await onDisk("full-check", async (disk) => {
      fs.cpSync(template, disk.root, { recursive: true });
      disk.fill();
      const engine = await signInEngine(disk.root, { fixture: { carrier: disk.carrier } });
      const during = await statesOf(engine);
      disk.free();
      const after = await statesOf(engine);
      await engine.stop();
      const full = "unknown storage_full";
      expect({ during, after }).toEqual({ during: { journal: full, settings: full, accounts: full, account_list: full }, after: allReady });
    });
  });

  test.each(stores)("a broken key for %s on a device without an account shows after the sign-in that failed on it, and ends once the key is gone", async (store) => {
    const root = scratch("broken-key");
    fs.mkdirSync(path.dirname(keyAt(root, store)), { recursive: true });
    fs.writeFileSync(keyAt(root, store), new Uint8Array(31).fill(8));
    const engine = await signInEngine(root);
    const before = await statesOf(engine);
    const reply = await engine.send({ integration });
    const refused = "attempt" in reply ? await engine.ends(reply.attempt) : reply;
    const after = [await statesOf(engine), await statesOf(engine)];
    fs.rmSync(keyAt(root, store));
    const repaired = await statesOf(engine);
    const account = await connectedAs(engine, engine.browser, "ann");
    expect({ before, refused, after, repaired, states: await statesOf(engine), account: account.length }).toEqual({
      before: allReady,
      refused: { error: "StoreRefused", reason: "key_malformed" },
      after: [{ ...allReady, [store]: "key_malformed" }, { ...allReady, [store]: "key_malformed" }],
      repaired: allReady,
      states: allReady,
      account: 12,
    });
  });

  test.each(stores)("a damaged key beside the old file of %s is a missing one as soon as it is removed, and its own key opens the store again, all without a restart", async (store) => {
    const { root } = await worldOf("connected");
    const key = fs.readFileSync(keyAt(root, store));
    fs.writeFileSync(keyAt(root, store), "short");
    const engine = await signInEngine(root);
    const damaged = await statesOf(engine);
    fs.rmSync(keyAt(root, store));
    const removed = await statesOf(engine);
    fs.writeFileSync(keyAt(root, store), key);
    expect({ damaged, removed, restored: await statesOf(engine) }).toEqual({
      damaged: { ...allReady, [store]: "key_malformed" },
      removed: { ...allReady, [store]: store === "accounts" ? "key_missing" : "key_missing renew" },
      restored: allReady,
    });
  });

  const brokenKeys = [...stores.map((store) => [store, "on a device without an account"] as const), ...(["journal", "settings"] as const).map((store) => [store, "beside an account"] as const)];

  test.each(brokenKeys)("a broken key for %s %s stays broken while the key service gives no answer", async (store, where) => {
    const known = where === "beside an account";
    const root = known ? (await worldOf("connected")).root : scratch("broken-key");
    if (known) lose(root, store);
    fs.mkdirSync(path.dirname(keyAt(root, store)), { recursive: true });
    fs.writeFileSync(keyAt(root, store), "short");
    const service = keyService(root);
    const engine = await signInEngine(root, { fixture: service.fixture });
    if (known) await engine.ask("storage renew", renewed(store));
    else await engine.signIn({ integration });
    const seen = [(await statesOf(engine))[store]];
    service.script.lookup = () => unavailable("Indeterminate");
    seen.push((await statesOf(engine))[store]);
    service.script.lookup = undefined;
    seen.push((await statesOf(engine))[store]);
    fs.rmSync(keyAt(root, store));
    seen.push((await statesOf(engine))[store]);
    expect(seen).toEqual(["key_malformed", "key_malformed", "key_malformed", known ? "missing renew" : "ready"]);
  });

  test("a store that is missing offers a new start only while the key service is open", async () => {
    const { root } = await worldOf("connected");
    lose(root, "journal");
    const service = keyService(root);
    const engine = await signInEngine(root, { fixture: service.fixture });
    const seen = [(await statesOf(engine))["journal"]];
    service.script.keyring = Effect.succeed(unavailable("DefaultLocked"));
    seen.push((await statesOf(engine))["journal"]);
    service.script.keyring = undefined;
    seen.push((await statesOf(engine))["journal"]);
    expect(seen).toEqual(["missing renew", "missing", "missing renew"]);
  });

  test("a store that is missing offers no new start while another one is locked", async () => {
    const { root } = await worldOf("connected");
    lose(root, "settings");
    const service = keyService(root);
    service.script.lookup = (ref) => (ref.account === refs.journal ? unavailable("DefaultLocked") : undefined);
    const engine = await signInEngine(root, { fixture: service.fixture });
    expect(await statesOf(engine)).toEqual({ ...allReady, journal: "locked", settings: "missing" });
  });

  test.each(["journal", "settings"] as const)("a %s store with a damaged page answers until a call meets the page, then needs a restart, and can be renewed after it", async (store) => {
    const met = "unknown restart, StoreLocked, InputInvalid, unreadable renew, ready";
    const { root: whole } = await worldOf("connected");
    const pages = fs.statSync(fileOf(whole, store)).size / 4096;
    const seen: Array<string> = [];
    for (let page = 1; page < pages && !seen.includes(met); page += 1) {
      const { root, account } = await worldOf("connected");
      overwritten(fileOf(root, store), page * 4096, (page + 1) * 4096);
      const engine = await signInEngine(root);
      const [name, input] = needing[store](account);
      const answers = [];
      for (const [action, asked] of [[name, input], ["tool call", send(account, "i-2", "again")], ["tool call", { tool: "whoami", account, input: {} }]] as const) answers.push(reasonIn(await engine.ask(action, asked)));
      const renewedIn = async (running: SignInEngine) => {
        await running.ask("storage renew", renewed(store));
        return (await statesOf(running))[store];
      };
      const state = (await statesOf(engine))[store];
      if (state === "ready") {
        seen.push(answers.join(", "));
        continue;
      }
      if (state === "unreadable renew") {
        seen.push([state, await renewedIn(engine)].join(", "));
        continue;
      }
      const after = [state, reasonIn(await engine.ask(name, input)), tagIn(await engine.ask("storage renew", renewed(store)))];
      await engine.stop();
      const next = await signInEngine(root);
      seen.push([...after, (await statesOf(next))[store], await renewedIn(next)].join(", "));
    }
    expect(seen).toContain(met);
    expect(seen.filter((one) => ![met, "unreadable renew, ready", "answered, answered, answered"].includes(one))).toEqual([]);
  }, 60_000);

  test.each(["without its file", "without its key", "with a broken key", "with a damaged first page"] as const)("a tool call says the same as storage check about the settings store %s", async (loss) => {
    const { root, account } = await worldOf("connected");
    losses[loss].lose(root, "settings");
    const engine = await signInEngine(root);
    const calls = [send(account, "i-2", "again"), { tool: "whoami", account, input: {} }];
    const said = [];
    for (const call of calls) said.push(reasonIn(await engine.ask("tool call", call)));
    expect(said).toEqual([losses[loss].says("settings"), losses[loss].says("settings")]);
  });

  const repairs = {
    "its key is back": async (engine: SignInEngine, root: string, key: Uint8Array) => {
      fs.writeFileSync(keyAt(root, "settings"), key);
      await statesOf(engine);
    },
    "a new store has its place": async ({ ask }: SignInEngine) => ask("storage renew", renewed("settings")),
  } as const;

  const unsent = ["absent", "not_sent"] as const;

  test.each(unsent.flatMap((state) => (Object.keys(repairs) as ReadonlyArray<keyof typeof repairs>).map((repair) => [state, repair] as const)))("a send without the key of the settings says so, its attempt stays %s, and it goes out once after %s", async (state, repair) => {
    const { root, account } = await worldOf("connected");
    if (state === "not_sent") {
      const cut = await signInEngine(root, {}, ({ operation }) => (operation === "composeToken" ? json(404, { error: "not-found" }) : undefined));
      await cut.ask("tool call", send(account, "i-2", "again"));
      await cut.stop();
    }
    const key = fs.readFileSync(keyAt(root, "settings"));
    fs.rmSync(keyAt(root, "settings"));
    const engine = await signInEngine(root);
    const again = () => engine.ask("tool call", send(account, "i-2", "again"));
    const attempt = async () => Object(await engine.ask("attempt show", { tool: "send_message", account, intentId: "i-2" })).state;
    const refused = [reasonIn(await again()), await attempt(), engine.browser.site.mutations()];
    await repairs[repair](engine, root, key);
    const sent = [tagIn(await again()), await again(), await attempt(), engine.browser.site.mutations()];
    expect({ refused, sent }).toEqual({ refused: ["StoreRefused key_missing", state, 0], sent: ["answered", { result: { duplicateOf: expect.any(String), outcome: "committed" } }, "committed", 1] });
  });

  test.skipIf(!openFilesMove)("a register that the first sign-in of this run made needs a restart once another file has its place", async () => {
    const root = scratch("first-sign-in");
    const engine = await signInEngine(root);
    await connectedAs(engine, engine.browser, "ann");
    const before = await statesOf(engine);
    const file = fileOf(root, "accounts");
    fs.renameSync(file, asideOf(file));
    fs.copyFileSync(asideOf(file), file);
    expect({ before, after: await statesOf(engine) }).toEqual({ before: allReady, after: { ...allReady, accounts: "unknown restart" } });
  });

  test("a missing journal whose new key is broken offers no new start after the one that failed on it", async () => {
    const { root } = await worldOf("connected");
    lose(root, "journal");
    fs.writeFileSync(keyAt(root, "journal"), new Uint8Array(31).fill(8));
    const engine = await signInEngine(root);
    const before = await statesOf(engine);
    const renewal = reasonIn(await engine.ask("storage renew", renewed("journal")));
    expect({ before: before["journal"], renewal, after: (await statesOf(engine))["journal"], there: fs.existsSync(journalFile(root)) }).toEqual({ before: "missing renew", renewal: "StoreRefused key_malformed", after: "key_malformed", there: false });
  });

  test("a folder in the place of a file is unknown, starts nothing new and stays", async () => {
    const seen = [];
    for (const store of ["journal", "settings", "accounts", "account_list"] as const) {
      const { root } = await worldOf("connected");
      const file = placeOf(root, store);
      fs.renameSync(file, asideOf(file));
      fs.mkdirSync(file);
      const engine = await signInEngine(root);
      seen.push([(await statesOf(engine))[store], reasonIn(await engine.ask("storage renew", { store })) === "answered", fs.statSync(file).isDirectory(), asideFiles(root)]);
    }
    expect(seen).toEqual(Array.from({ length: 4 }, () => ["unknown", false, true, []]));
  }, 60_000);

  const answers = {
    "an error": { lookup: unavailable("Indeterminate"), keyring: undefined, state: "unknown" },
    "a refusal": { lookup: unavailable("Denied"), keyring: undefined, state: "unknown" },
    "a timeout": { lookup: undefined, keyring: unavailable("Indeterminate"), state: "unknown" },
    "a locked service": { lookup: undefined, keyring: unavailable("DefaultLocked"), state: "locked" },
  } as const;

  test.each(Object.keys(answers) as ReadonlyArray<keyof typeof answers>)("%s of the key service is never a lost key, starts no new journal, and ends without a restart", async (name) => {
    const { root } = await worldOf("connected");
    fs.rmSync(keyAt(root, "journal"));
    const before = Bun.hash(fs.readFileSync(journalFile(root)));
    const service = keyService(root);
    const { lookup, keyring, state } = answers[name];
    service.script.lookup = (ref) => (ref.account === refs.journal ? lookup : undefined);
    service.script.keyring = keyring === undefined ? undefined : Effect.succeed(keyring);
    const engine = await signInEngine(root, { fixture: service.fixture });
    const during = { states: await statesOf(engine), renewal: tagIn(await engine.ask("storage renew", renewed("journal"))), same: Bun.hash(fs.readFileSync(journalFile(root))) === before, aside: asideFiles(root) };
    service.script.lookup = undefined;
    service.script.keyring = undefined;
    expect({ during, after: await statesOf(engine) }).toEqual({ during: { states: { ...allReady, journal: state }, renewal: "StoreLocked", same: true, aside: [] }, after: { ...allReady, journal: "key_missing renew" } });
  });

  test("does not call a key lost once the key service is locked again", async () => {
    const { root } = await worldOf("connected");
    fs.rmSync(keyAt(root, "journal"));
    const service = keyService(root);
    const engine = await signInEngine(root, { fixture: service.fixture });
    const open = await statesOf(engine);
    service.script.keyring = Effect.succeed(unavailable("DefaultLocked"));
    expect({ open, locked: await statesOf(engine) }).toEqual({ open: { ...allReady, journal: "key_missing renew" }, locked: { ...allReady, journal: "locked" } });
  });

  test("answers unknown within 5 seconds while the key service hangs, and two calls at once ask it once", async () => {
    const { root } = await worldOf("connected");
    fs.rmSync(keyAt(root, "journal"));
    const service = keyService(root);
    const engine = await signInEngine(root, { fixture: service.fixture });
    const hang = gate();
    service.script.keyring = Effect.as(hang.wait, ready);
    const before = service.asked.keyring;
    const started = performance.now();
    const states = await Promise.all([statesOf(engine), statesOf(engine)]);
    const took = performance.now() - started;
    const asked = service.asked.keyring - before;
    hang.open();
    service.script.keyring = undefined;
    expect({ states, asked, after: await statesOf(engine) }).toEqual({ states: [{ ...allReady, journal: "unknown" }, { ...allReady, journal: "unknown" }], asked: 1, after: { ...allReady, journal: "key_missing renew" } });
    expect(took).toBeLessThan(5_000);
  }, 30_000);

  test("a disk error while a store opens is unknown, and starts no new journal", async () => {
    const { root } = await worldOf("connected");
    const before = Bun.hash(fs.readFileSync(journalFile(root)));
    const failing = {
      ...nativeCarrier,
      openExisting: (file: string, key: Uint8Array) => {
        if (file === journalFile(root)) throw Object.assign(new Error("disk I/O error"), { code: 10, extendedCode: 266, errno: 266, osErrno: 5, operation: "verify" });
        return nativeCarrier.openExisting(file, key);
      },
    };
    const engine = await signInEngine(root, { fixture: { carrier: failing } });
    expect({ states: await statesOf(engine), renewal: tagIn(await engine.ask("storage renew", renewed("journal"))), same: Bun.hash(fs.readFileSync(journalFile(root))) === before, aside: asideFiles(root) }).toEqual({
      states: { ...allReady, journal: "unknown" },
      renewal: "StoreLocked",
      same: true,
      aside: [],
    });
  });

  test.skipIf(!openFilesMove).each(["journal", "settings", "accounts", "account_list"] as const)("%s, gone while the engine runs, needs a restart, also with a copy in its place, and none once the file itself is back", async (store) => {
    const { root } = await worldOf("disconnected");
    const file = placeOf(root, store);
    const engine = await signInEngine(root);
    const seen = [];
    fs.renameSync(file, asideOf(file));
    seen.push(await statesOf(engine));
    fs.copyFileSync(asideOf(file), file);
    seen.push(await statesOf(engine));
    fs.renameSync(asideOf(file), file);
    seen.push(await statesOf(engine));
    expect(seen).toEqual([{ ...allReady, [store]: "missing restart" }, { ...allReady, [store]: "unknown restart" }, allReady]);
  });

  test.skipIf(!openFilesMove)("a copy of the register that came back while the engine runs takes no new sign-in and no deletion, and the accounts stay readable", async () => {
    const { root, account } = await worldOf("disconnected");
    const file = fileOf(root, "accounts");
    const engine = await signInEngine(root);
    fs.renameSync(file, asideOf(file));
    fs.copyFileSync(asideOf(file), file);
    const before = Bun.hash(fs.readFileSync(file));
    const answers = { signIn: await engine.signIn({ integration }), repair: await engine.signIn({ account }), deleted: tagIn(await engine.ask("account delete-data", { account, classes: ["mirror"] })), list: tagIn(await engine.ask("account list", {})) };
    expect({ answers, same: Bun.hash(fs.readFileSync(file)) === before, asked: engine.asked() }).toEqual({ answers: { signIn: "StoreLocked", repair: "StoreLocked", deleted: "StoreLocked", list: "answered" }, same: true, asked: nothing });
  });
});

describe("the renewal of a store that is there", () => {
  const losses = {
    "whose key is gone": (root: string, store: "journal" | "settings") => fs.rmSync(keyAt(root, store)),
    "whose key does not fit": (root: string, store: "journal" | "settings") => fs.writeFileSync(keyAt(root, store), new Uint8Array(32).fill(8)),
    "that is damaged": (root: string, store: "journal" | "settings") => overwritten(fileOf(root, store), 512, 4096),
  } as const;

  const cases = (["journal", "settings"] as const).flatMap((store) => (Object.keys(losses) as ReadonlyArray<keyof typeof losses>).map((loss) => [store, loss] as const));

  test.each(cases)("%s %s: puts the old file aside unchanged, starts a new one, and names the time of it also after a restart", async (store, loss) => {
    const { root, account } = await worldOf("connected");
    losses[loss](root, store);
    const old = Bun.hash(fs.readFileSync(fileOf(root, store)));
    const { clock, at } = shifted();
    at("2026-12-09T10:00:00.000Z");
    const engine = await signInEngine(root, { clock });
    const answer = await engine.ask("storage renew", renewed(store));
    const timeOf = async (held: SignInEngine) => (await checked(held)).flatMap(({ store: named, renewedAt }: Record<string, unknown>) => (renewedAt === null ? [] : [[named, DateTime.isDateTime(renewedAt) ? DateTime.formatIso(renewedAt).slice(0, 16) : ""]]));
    const first = { states: await statesOf(engine), times: await timeOf(engine), message: tagIn(await engine.ask("tool call", send(account, "i-2", "again"))) };
    await engine.stop();
    const next = await signInEngine(root, { clock });
    expect({ answer: Object(answer).renewed, left: Object(answer).missing, first, times: await timeOf(next), aside: asideFiles(root), kept: asideHashes(root) }).toEqual({
      answer: store,
      left: [],
      first: { states: allReady, times: [[store, "2026-12-09T10:00"]], message: store === "journal" ? "RateLimited" : "answered" },
      times: [[store, "2026-12-09T10:00"]],
      aside: [expect.stringMatching(new RegExp(`^${path.basename(fileOf(root, store))}\\.2026-12-09T10-\\d\\d-\\d\\dZ\\.lost$`, "u"))],
      kept: [old],
    });
  });

  test("names it before anything changes, with what a new one loses", async () => {
    const { root } = await worldOf("connected");
    fs.rmSync(keyAt(root, "settings"));
    const engine = await signInEngine(root);
    const answer = await engine.ask("storage renew", {});
    expect({ answer, aside: asideFiles(root) }).toEqual({
      answer: { renewed: null, missing: [{ store: "settings", state: "key_missing", file: settingsFile(root), restartFirst: false, canRenew: true, lost: ["own_limits", "working_times", "earlier_settings"] }], usedLimits: [] },
      aside: [],
    });
  });

  test("asks for the key once more, so a key that came back opens the old journal and nothing moves", async () => {
    const { root, account } = await worldOf("connected");
    const key = fs.readFileSync(keyAt(root, "journal"));
    fs.rmSync(keyAt(root, "journal"));
    const engine = await signInEngine(root);
    const lost = await statesOf(engine);
    fs.writeFileSync(keyAt(root, "journal"), key);
    const renewal = tagIn(await engine.ask("storage renew", renewed("journal")));
    const again = await engine.ask("tool call", send(account, "i-1"));
    expect({ lost: lost["journal"], renewal, states: await statesOf(engine), again, aside: asideFiles(root) }).toEqual({
      lost: "key_missing renew",
      renewal: "InputInvalid",
      states: allReady,
      again: { result: { duplicateOf: expect.any(String), outcome: "committed" } },
      aside: [],
    });
  });

  test("refuses a journal whose key is broken, with the reason, before any file moves", async () => {
    const { root } = await worldOf("connected");
    const service = keyService(root);
    service.script.lookup = (ref) => (ref.account === refs.journal ? found(new Uint8Array(31)) : undefined);
    const engine = await signInEngine(root, { fixture: service.fixture });
    const before = Bun.hash(fs.readFileSync(journalFile(root)));
    expect({ renewal: reasonIn(await engine.ask("storage renew", renewed("journal"))), same: Bun.hash(fs.readFileSync(journalFile(root))) === before, aside: asideFiles(root) }).toEqual({ renewal: "StoreRefused key_malformed", same: true, aside: [] });
  });

  test.each([
    ["refuses the new key", unavailable("Denied")],
    ["answers with another key", found(new Uint8Array(32).fill(9))],
    ["holds no key afterwards", { _tag: "Missing" }],
  ] as const)("a key service that %s leaves the old journal and its state in place", async (_, answer) => {
    const { root } = await worldOf("connected");
    fs.rmSync(keyAt(root, "journal"));
    const old = Bun.hash(fs.readFileSync(journalFile(root)));
    const engine = await signInEngine(root, { fixture: { credentials: { ...fileCredentials(root), create: () => Effect.succeed(answer) } } });
    const renewal = tagIn(await engine.ask("storage renew", renewed("journal")));
    expect({ renewal, same: Bun.hash(fs.readFileSync(journalFile(root))) === old, aside: asideFiles(root), left: fs.readdirSync(path.dirname(journalFile(root))).filter((name) => name.includes(".partial")), state: (await statesOf(engine))["journal"] }).toEqual({ renewal: "StoreLocked", same: true, aside: [], left: [], state: "key_missing renew" });
  });

  test("a second renewal keeps the file that the first one put aside", async () => {
    const { root } = await worldOf("connected");
    const olds: Array<ReturnType<typeof Bun.hash>> = [];
    for (let time = 0; time < 2; time += 1) {
      fs.rmSync(keyAt(root, "settings"));
      olds.push(Bun.hash(fs.readFileSync(settingsFile(root))));
      await renewing(root, "settings");
    }
    const kept = asideHashes(root);
    expect({ files: kept.length, all: olds.every((old) => kept.includes(old)), different: new Set(olds).size }).toEqual({ files: 2, all: true, different: 2 });
  });

  const renewedWhile = async (store: "journal" | "settings", loss: keyof typeof losses, filling: (disk: Disk, time: number) => void) => {
    const { root: template } = await worldOf("connected");
    return onDisk("full-renewal", async (disk) => {
      const { root, free, carrier } = disk;
      fs.cpSync(template, root, { recursive: true });
      losses[loss](root, store);
      const old = Bun.hash(fs.readFileSync(fileOf(root, store)));
      const engine = await signInEngine(root, { fixture: { carrier } });
      const seen: Array<unknown> = [];
      let answer = "";
      for (let time = 1; time < 40 && answer !== "answered"; time += 1) {
        filling(disk, time);
        answer = Object(await engine.ask("storage renew", renewed(store)))._tag ?? "answered";
        free();
        if (answer !== "answered") seen.push({ answer, same: Bun.hash(fs.readFileSync(fileOf(root, store))) === old, aside: asideFiles(root), state: (await statesOf(engine))[store] });
      }
      const end = { answer, kept: asideHashes(root).map((hash) => hash === old), states: await statesOf(engine) };
      await engine.stop();
      return { seen, end };
    });
  };

  const refusedByDisk = (loss: keyof typeof losses) => ({ answer: "StorageFull", same: true, aside: [], state: loss === "whose key is gone" ? "key_missing renew" : "unreadable renew" });

  test.each(cases)("a disk that gets full at any write of a new %s store leaves the old one %s and its state in place, and the renewal works once there is space", async (store, loss) => {
    const { seen, end } = await renewedWhile(store, loss, (disk, time) => disk.fillAtWrite(time));
    expect(seen.length).toBeGreaterThan(0);
    expect({ seen, end }).toEqual({ seen: seen.map(() => refusedByDisk(loss)), end: { answer: "answered", kept: [true], states: allReady } });
  }, 60_000);

  test.each(cases)("a disk that is full before the renewal of a %s store %s leaves the old one and its state in place", async (store, loss) => {
    const { seen, end } = await renewedWhile(store, loss, (disk, time) => {
      if (time === 1) disk.fill();
    });
    expect({ seen, end }).toEqual({ seen: [refusedByDisk(loss)], end: { answer: "answered", kept: [true], states: allReady } });
  });

  test("the old file counts in the storage, stays through the deletion of the browser folder, and goes with the stored messages of an account", async () => {
    const { root, account } = await worldOf("disconnected");
    fs.rmSync(keyAt(root, "journal"));
    const engine = await signInEngine(root);
    await engine.ask("storage renew", renewed("journal"));
    const names = asideFiles(root);
    const size = fs.statSync(path.join(path.dirname(journalFile(root)), names[0] ?? "")).size;
    const shown = Object(await engine.ask("storage show", {})).destinations.flatMap(({ categories }: { readonly categories: ReadonlyArray<Record<string, unknown>> }) => categories.filter(({ category }) => category === "kept").map(({ files, apparent }) => [files, apparent]));
    await engine.ask("account delete-data", { account, classes: ["browser"] });
    const after = [asideFiles(root)];
    await engine.ask("account delete-data", { account, classes: ["mirror"] });
    after.push(asideFiles(root));
    expect({ shown, after, there: fs.existsSync(journalFile(root)) }).toEqual({ shown: [[1, size]], after: [names, []], there: true });
  });

  test.each([
    ["before the new key", "journal-key", "key_missing renew"],
    ["after the new file is written", "journal-close", "unreadable renew"],
  ] as const)("an engine that is killed %s leaves the old journal in its place, and it can be renewed", async (_, halt, state) => {
    const { root, account } = await worldOf("connected");
    fs.rmSync(keyAt(root, "journal"));
    const old = Bun.hash(fs.readFileSync(journalFile(root)));
    const spawned = Bun.spawn([process.execPath, path.join(import.meta.dir, "..", "test", "mirror-start-child.ts"), root, "renew", "a", halt], { stdout: "pipe", stderr: "pipe" });
    const [stdout] = await Promise.all([new Response(spawned.stdout).text(), spawned.exited]);
    const engine = await signInEngine(root);
    const before = { states: await statesOf(engine), same: Bun.hash(fs.readFileSync(journalFile(root))) === old, aside: asideFiles(root) };
    await engine.ask("storage renew", renewed("journal"));
    expect({ stopped: stdout.trim().split("\n").at(-1), before, after: await statesOf(engine), message: tagIn(await engine.ask("tool call", send(account, "i-1"))), kept: asideHashes(root) }).toEqual({
      stopped: `killed-after-${halt}`,
      before: { states: { ...allReady, journal: state }, same: true, aside: [] },
      after: allReady,
      message: "RateLimited",
      kept: [old],
    });
  });
});

test("the log says once that the saved data of an account has lost its key, and its reads go on", async () => {
  const { root, account } = await worldOf("connected");
  fs.rmSync(keyFile(root, { purpose: "mirror", account, generation: "g1" }));
  const engine = await signInEngine(root);
  const reads = [];
  for (let time = 0; time < 3; time += 1) reads.push(tagIn(await engine.ask("tool call", conversation(account))));
  expect({ reads, lines: engine.logs.filter((line) => line.includes("its key is no longer")) }).toEqual({ reads: ["answered", "answered", "answered"], lines: [expect.stringContaining(account)] });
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
