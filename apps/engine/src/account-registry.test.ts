import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { GrantAccess } from "@ownmcp/contracts/grant";
import { Unicode } from "@ownmcp/mirror/unicode";
import { Context, Deferred, Effect, Exit, Fiber, Layer, Logger, Option, Result, Schema, Scope, Stream } from "effect";
import { onDisk } from "../test/full-disk.ts";
import { noEdit } from "../test/grants.ts";
import { scratch } from "../test/harness.ts";
import { unicode } from "../test/mirror-start.ts";
import { callAction, fixtureLogo, fixtureRecipes, fixtureSite, integration, layerFenceOpen, platformAt, runDaemon, scriptedLease, seedAccounts, testEndpoint } from "../test/platform-engine.ts";
import { whileHeld } from "../test/registered-accounts.ts";
import { freshSelector, layerAccountRegistry, layerRegistered, registryFile } from "./account-registry.ts";
import { AccountRegistry, AccountSource, layerAccounts, Recipes, type Registered } from "./accounts.ts";
import { PlatformTools } from "./admission.ts";
import { listAccounts } from "./catalog-actions.ts";
import { mirrorLayout } from "./mirror-layout.ts";
import { AccountLease, layerPlatformDispatcher, PlatformDispatcher } from "./dispatch.ts";
import { owner, Principal } from "./profiles.ts";
import { layerSettings } from "./settings.ts";

const decodeAccess = Schema.decodeUnknownSync(GrantAccess);

const opened = async (root: string, logs: string[] = []) => {
  const scope = Effect.runSync(Scope.make());
  const context = await Effect.runPromise(Scope.provide(Layer.build(layerRegistered.pipe(Layer.provideMerge(layerAccountRegistry(root)), Layer.provide(layerFenceOpen))), scope).pipe(Effect.provide(Logger.layer([Logger.make(({ message }) => void logs.push(String(message)))]))));
  return { registry: Context.get(context, AccountRegistry), source: Context.get(context, AccountSource), close: () => Effect.runPromise(Scope.close(scope, Exit.void)) };
};

const within = async <A>(root: string, use: (opened: { readonly registry: AccountRegistry; readonly source: AccountSource["Service"] }) => Promise<A>, logs?: string[]) => {
  const { close, ...held } = await opened(root, logs);
  try {
    return await use(held);
  } finally {
    await close();
  }
};

const rowsOf = (registry: AccountRegistry) => Effect.runPromise(registry.known);

const enrolledIn = async (registry: AccountRegistry, on = integration) => {
  const account = freshSelector();
  expect(await Effect.runPromise(registry.enrol(account, on, "several"))).toEqual({ _tag: "Done", account, connection: 1 });
  return account;
};

const fenced = (root: string) => {
  const { fence } = mirrorLayout(root);
  fs.mkdirSync(path.dirname(fence), { recursive: true });
  fs.writeFileSync(fence, "a store of this device");
};

const filesIn = (root: string) =>
  fs
    .readdirSync(root, { recursive: true, encoding: "utf8" })
    .filter((name) => !name.endsWith("-shm") && fs.statSync(path.join(root, name)).isFile())
    .sort()
    .map((name) => [name, fs.readFileSync(path.join(root, name)).toString("base64")]);

const holding = `
import { Database } from "bun:sqlite";
const db = new Database(process.env.REGISTRY);
db.exec("PRAGMA locking_mode = EXCLUSIVE");
db.exec("BEGIN IMMEDIATE");
console.log("held");
await Bun.sleep(500);
db.exec("COMMIT");
db.close();
`.replaceAll("\n", " ");

const kinds = ["enrol", "pause", "resume", "disconnect", "connect", "signedOut", "unauthorized", "checkpoint", "signedIn", "late", "start", "kill"] as const;

type Kind = (typeof kinds)[number];

type Event = { readonly kind: Kind; readonly target: number };

const generator = (seed: number) => {
  let state = seed >>> 0;
  return (bound: number) => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) % bound;
  };
};

const sequences = (count: number, seed: number) => {
  const draw = generator(seed);
  return Array.from({ length: count }, () => [
    { kind: "enrol" as const, target: 0 },
    ...Array.from({ length: 1 + draw(12) }, (): Event => ({ kind: kinds[draw(kinds.length)] ?? "start", target: draw(4) })),
  ]);
};

const sightings = { signedOut: "SignedOutSeen", checkpoint: "CheckpointSeen", signedIn: "SignedInSeen" } as const;

const ownerEvents = { pause: "Pause", resume: "Resume", disconnect: "Disconnect" } as const;

const violationsOf = async (events: ReadonlyArray<Event>, directory: string) => {
  let root = path.join(directory, "0");
  let held = await opened(root);
  const broken: Array<string> = [];
  const earlier = new Map<string, number>();
  const same = (law: string, left: unknown, right: unknown) => {
    if (JSON.stringify(left) !== JSON.stringify(right)) broken.push(`${law}: ${JSON.stringify(left)} became ${JSON.stringify(right)}`);
  };
  try {
    for (const [at, { kind, target }] of events.entries()) {
      const before = await rowsOf(held.registry);
      const row = before[target % Math.max(1, before.length)];
      const others = (rows: ReadonlyArray<Registered>) => rows.filter(({ account }) => account !== row?.account);
      if (kind === "enrol" || row === undefined) {
        const account = await enrolledIn(held.registry);
        const rows = await rowsOf(held.registry);
        same("an enrolment leaves the others as they are", before, rows.filter((candidate) => candidate.account !== account));
        same("no number comes twice", rows.length, new Set(rows.map(({ number }) => number)).size);
        continue;
      }
      if (kind === "start" || kind === "kill") {
        if (kind === "kill") {
          const copy = path.join(directory, `${at + 1}`);
          fs.cpSync(root, copy, { recursive: true, filter: (file) => !file.endsWith("-shm") });
          root = copy;
        }
        await held.close();
        held = await opened(root);
        same(`a ${kind} keeps every account`, before, await rowsOf(held.registry));
        continue;
      }
      const connection = row.held?.connection ?? 0;
      const { registry } = held;
      if (kind === "late") {
        const old = earlier.get(row.account);
        if (old === undefined) continue;
        await Effect.runPromise(registry.apply(row.account, { _tag: "SignedOutSeen", connection: old }));
        await Effect.runPromise(registry.apply(row.account, { _tag: "SignedInSeen", connection: old }));
        await Effect.runPromise(registry.connect(row.account, old, "several"));
        same("an answer from before a disconnect or a connect changes nothing", before, await rowsOf(registry));
        continue;
      }
      let started = false;
      if (kind === "connect") started = (await Effect.runPromise(registry.connect(row.account, connection, "several")))._tag === "Done";
      else if (kind === "unauthorized") await Effect.runPromise(registry.apply(row.account, { _tag: "UnauthorizedSeen", connection, at: at * 40_000 }));
      else if (kind === "signedOut" || kind === "checkpoint" || kind === "signedIn") await Effect.runPromise(registry.apply(row.account, { _tag: sightings[kind], connection }));
      else {
        const event = { _tag: ownerEvents[kind] };
        const first = await Effect.runPromise(registry.apply(row.account, event));
        started = kind === "disconnect" && first._tag === "Moved";
        const once = await rowsOf(registry);
        const second = await Effect.runPromise(registry.apply(row.account, event));
        same(`a second ${kind} changes nothing`, once, await rowsOf(registry));
        same(`a second ${kind} answers like the first`, first._tag === "Moved" ? "Unchanged" : first._tag, second._tag);
      }
      const rows = await rowsOf(registry);
      if (started) earlier.set(row.account, connection);
      same("an event on one account leaves the others as they are", others(before), others(rows));
      same("an account keeps its number", row.number, rows.find(({ account }) => account === row.account)?.number);
    }
    return broken;
  } finally {
    await held.close();
  }
};

describe("the registry of accounts", () => {
  test("keeps its laws over 200 generated sequences with starts and kills", async () => {
    const directory = scratch("registry-laws");
    const broken: Array<unknown> = [];
    for (const [at, events] of sequences(200, 20_261_223).entries()) {
      const violations = await violationsOf(events, path.join(directory, `${at}`));
      if (violations.length > 0) broken.push({ events: events.map(({ kind, target }) => `${kind} ${target}`).join(", "), violations });
    }
    expect(broken).toEqual([]);
  });

  test("a start creates it for the owner of the device alone", async () => {
    const root = scratch("registry-new");
    await within(root, async ({ registry }) => {
      await enrolledIn(registry);
      const files = ["accounts.sqlite", "accounts.sqlite-shm", "accounts.sqlite-wal"];
      expect(fs.readdirSync(root).sort()).toEqual(files);
      if (process.platform !== "win32") expect(files.map((name) => fs.statSync(path.join(root, name)).mode & 0o777)).toEqual([0o600, 0o600, 0o600]);
    });
  });

  test("a kill before it is whole, and one before the first store, leave a device that can take an account", async () => {
    const root = scratch("registry-kill");
    fs.writeFileSync(`${registryFile(root)}.partial`, "half a file");
    await within(root, async ({ registry }) => expect(await rowsOf(registry)).toEqual([]));
    fenced(root);
    await within(root, async ({ registry }) => void (await enrolledIn(registry)));
  });

  test.each([
    ["missing", /: it is missing or empty beside the stores of this device\.$/, async () => {}],
    ["empty", /: it is missing or empty beside the stores of this device\.$/, async (root: string) => fs.writeFileSync(registryFile(root), "")],
    ["damaged", /: SQLiteError code SQLITE_NOTADB errno 26 at .*account-registry\.ts:\d+:\d+/, async (root: string) => fs.writeFileSync(registryFile(root), "no registry, ".repeat(400))],
    [
      "without its table",
      /: SQLiteError code SQLITE_ERROR errno 1 at .*account-registry\.ts:\d+:\d+/,
      async (root: string) => {
        await within(root, async ({ registry }) => enrolledIn(registry));
        const db = new Database(registryFile(root));
        db.exec("DROP TABLE account");
        db.close();
      },
    ],
    [
      "of a later version",
      /: it has version 3, and this engine reads version 2\.$/,
      async (root: string) => {
        await within(root, async ({ registry }) => enrolledIn(registry));
        const db = new Database(registryFile(root));
        db.exec("PRAGMA user_version = 3");
        db.close();
      },
    ],
  ] as const)("a registry that is %s beside a store of the device answers why, logs its reason once, holds no account active and stays as it is", async (name, reason, prepare) => {
    const root = scratch("registry-unread");
    await prepare(root);
    fenced(root);
    const before = filesIn(root);
    const logs: string[] = [];
    const seen = await within(root, async ({ registry, source }) => {
      const failure = <A, E extends { readonly _tag: string }>(effect: Effect.Effect<A, E>) => Effect.runPromise(Effect.map(Effect.flip(effect), (error) => [error._tag, "store" in error ? error.store : "reason" in error ? error.reason : ""].join(" ").trim()));
      return {
        known: await failure(source.known),
        current: await Effect.runPromise(source.current),
        paused: await failure(registry.apply(freshSelector(), { _tag: "Pause" })),
        enrolled: await Effect.runPromise(registry.enrol(freshSelector(), integration, "one")),
        connected: await Effect.runPromise(registry.connect(freshSelector(), 1, "one")),
      };
    }, logs);
    const why = name === "missing" ? "StoreMissing account_list" : name === "empty" || name === "damaged" ? "StoreRefused unreadable" : name === "of a later version" ? "StoreRefused newer_version" : "StoreRefused";
    expect(seen).toEqual({ known: why, current: [], paused: why, enrolled: { _tag: "Unclear" }, connected: { _tag: "Unclear" } });
    expect(filesIn(root)).toEqual(before);
    expect(logs).toEqual([expect.stringMatching(reason)]);
  });

  test("a site with the limit one takes no second connected account, and a removed one comes back once the other is gone", async () => {
    await within(scratch("registry-limit"), async ({ registry }) => {
      const run = Effect.runPromise;
      const [first, second] = [freshSelector(), freshSelector()];
      const seen = [
        await run(registry.enrol(first, integration, "one")),
        await run(Effect.andThen(registry.apply(first, { _tag: "Pause" }), registry.enrol(second, integration, "one"))),
        await run(registry.connect(first, 1, "one")),
        await run(Effect.andThen(registry.apply(first, { _tag: "Disconnect" }), registry.enrol(second, integration, "one"))),
        await run(registry.connect(first, 3, "one")),
        await run(Effect.andThen(registry.apply(second, { _tag: "Disconnect" }), registry.connect(first, 3, "one"))),
      ];
      expect(seen).toEqual([
        { _tag: "Done", account: first, connection: 1 },
        { _tag: "Void", reason: "limit" },
        { _tag: "Done", account: first, connection: 2 },
        { _tag: "Done", account: second, connection: 1 },
        { _tag: "Void", reason: "limit" },
        { _tag: "Done", account: first, connection: 4 },
      ]);
    });
  });

  test("a write that fails is unclear, and no account is active once the rows cannot be read", async () => {
    const root = scratch("registry-failed");
    await within(root, async ({ registry, source }) => {
      const account = await enrolledIn(registry);
      const db = new Database(registryFile(root));
      db.exec("DROP TABLE account");
      db.close();
      const seen = [await Effect.runPromise(registry.enrol(freshSelector(), integration, "several")), await Effect.runPromise(registry.connect(account, 1, "several"))];
      expect({ seen, known: await Effect.runPromise(Effect.map(Effect.flip(source.known), ({ _tag }) => _tag)), current: await Effect.runPromise(source.current) }).toEqual({ seen: [{ _tag: "Unclear" }, { _tag: "Unclear" }], known: "StoreRefused", current: [] });
    });
  });

  const versionOne = (root: string) => {
    const db = new Database(registryFile(root), { create: true });
    db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE account (
        selector TEXT NOT NULL PRIMARY KEY CHECK (length(selector) = 12 AND selector NOT GLOB '*[^0-9a-z]*'),
        integration TEXT NOT NULL,
        number INTEGER NOT NULL CHECK (number > 0),
        connection INTEGER NOT NULL CHECK (connection > 0),
        state TEXT NOT NULL,
        signed_out INTEGER NOT NULL CHECK (signed_out IN (0, 1)),
        placement TEXT NOT NULL,
        UNIQUE (integration, number)
      ) STRICT;
      PRAGMA user_version = 1;
      INSERT INTO account VALUES ('activeaccoun', 'site', 1, 3, 'active', 0, 'device'), ('pausedaccoun', 'site', 2, 4, 'paused', 0, 'device'), ('signedoutacc', 'site', 3, 5, 'active', 1, 'device'), ('disconnected', 'site', 4, 6, 'disconnected', 0, 'device');
    `);
    db.close();
  };

  const versionOf = (root: string) => {
    const db = new Database(registryFile(root), { readonly: true });
    try {
      return db.query<{ readonly user_version: number }, []>("PRAGMA user_version").get()?.user_version;
    } finally {
      db.close();
    }
  };

  const plain = { signedOut: false, checkpoint: false, unauthorizedAt: undefined };

  const taken: ReadonlyArray<Registered> = [
    { account: "activeaccoun", integration: "site", number: 1, placement: "device", held: { _tag: "Active", connection: 3, ...plain } },
    { account: "pausedaccoun", integration: "site", number: 2, placement: "device", held: { _tag: "Paused", connection: 4, ...plain } },
    { account: "signedoutacc", integration: "site", number: 3, placement: "device", held: { _tag: "Active", connection: 5, ...plain, signedOut: true } },
    { account: "disconnected", integration: "site", number: 4, placement: "device", held: { _tag: "Disconnected", connection: 6 } },
  ];

  test("one of the first version opens with its accounts as they were, also at the start after, and then keeps a check", async () => {
    const root = scratch("registry-first");
    versionOne(root);
    const opens = [];
    for (let time = 0; time < 2; time++) opens.push(await within(root, ({ registry }) => rowsOf(registry)));
    await within(root, ({ registry }) => Effect.runPromise(registry.apply("activeaccoun", { _tag: "CheckpointSeen", connection: 3 })));
    const later = await within(root, async ({ registry }) => (await rowsOf(registry))[0]?.held);
    expect({ opens, version: versionOf(root), later }).toEqual({ opens: [taken, taken], version: 2, later: { _tag: "Active", connection: 3, ...plain, checkpoint: true } });
  });

  test("one of the first version whose upgrade was killed opens with its accounts as they were", async () => {
    const root = scratch("registry-cut");
    versionOne(root);
    const cut = `
const db = new (require("bun:sqlite").Database)(process.env.REGISTRY);
db.exec("BEGIN IMMEDIATE");
db.exec("ALTER TABLE account ADD COLUMN checkpoint INTEGER NOT NULL DEFAULT 0 CHECK (checkpoint IN (0, 1))");
db.exec("PRAGMA user_version = 2");
process.kill(process.pid, "SIGKILL");
`.replaceAll("\n", " ");
    await Bun.spawn([process.execPath, "-e", cut], { env: { ...process.env, REGISTRY: registryFile(root) }, stdout: "ignore", stderr: "ignore" }).exited;
    const version = versionOf(root);
    expect({ version, opened: await within(root, ({ registry }) => rowsOf(registry)), after: versionOf(root) }).toEqual({ version: 1, opened: taken, after: 2 });
  });

  const answerIn = (registry: AccountRegistry) => Effect.runPromise(Effect.match(registry.known, { onFailure: ({ _tag }) => _tag, onSuccess: (rows) => rows }));

  const upgradedAtWrite = (count: number) =>
    onDisk(`registry-upgrade-${count}`, async (disk) => {
      versionOne(disk.root);
      disk.fillAtWrite(count);
      const step = await within(disk.root, async ({ registry }) => {
        const first = await answerIn(registry);
        disk.free();
        return { first, next: await answerIn(registry) };
      });
      return { met: disk.met(), step: { ...step, version: versionOf(disk.root) } };
    });

  test("one of the first version on a disk that gets full at any write of its upgrade names the full disk, and opens with its accounts as they were in the same run once there is space", async () => {
    const steps = [];
    for (let count = 1; ; count += 1) {
      const { met, step } = await upgradedAtWrite(count);
      if (!met) break;
      steps.push(step);
    }
    expect(steps.length).toBeGreaterThan(0);
    expect(steps).toEqual(steps.map(({ first }) => ({ first: first === "StorageFull" ? first : taken, next: taken, version: 2 })));
    expect(steps.some(({ first }) => first === "StorageFull")).toBe(true);
  }, 60_000);

  test("one of the first version that a full disk and then another process keep from its upgrade stays as it was, and opens with its accounts as they were in the same run", () =>
    onDisk("registry-kept", async (disk) => {
      versionOne(disk.root);
      disk.fill();
      const seen = await within(disk.root, async ({ registry }) => {
        const full = await answerIn(registry);
        disk.free();
        const held = await whileHeld(disk.root, () => answerIn(registry));
        return { full, held, version: versionOf(disk.root), opened: await answerIn(registry) };
      });
      expect({ ...seen, after: versionOf(disk.root) }).toEqual({ full: "StorageFull", held: "StoreRefused", version: 1, opened: taken, after: 2 });
    }));

  test("an event that changes nothing is answered on a full disk, and one that does names the full disk and works once there is space", () =>
    onDisk("registry-event", async (disk) => {
      const seen = await within(disk.root, async ({ registry }) => {
        const account = await enrolledIn(registry);
        const answerTo = (kind: "SignedInSeen" | "CheckpointSeen") => Effect.runPromise(Effect.match(registry.apply(account, { _tag: kind, connection: 1 }), { onFailure: ({ _tag }) => _tag, onSuccess: ({ _tag }) => _tag }));
        disk.fill();
        const full = [await answerTo("SignedInSeen"), await answerTo("CheckpointSeen")];
        disk.free();
        return { full, free: [await answerTo("CheckpointSeen"), await answerTo("CheckpointSeen")] };
      });
      expect(seen).toEqual({ full: ["Unchanged", "StorageFull"], free: ["Moved", "Unchanged"] });
    }));

  test("a new one takes no account from the log of a lost one", async () => {
    const [lost, root] = [scratch("registry-lost"), scratch("registry-anew")];
    await within(lost, async ({ registry }) => {
      await enrolledIn(registry);
      fs.copyFileSync(`${registryFile(lost)}-wal`, `${registryFile(root)}-wal`);
    });
    await within(root, async ({ registry }) => {
      expect(await rowsOf(registry)).toEqual([]);
      await enrolledIn(registry);
    });
  });

  test("a start waits while another process holds it for a moment", async () => {
    const root = scratch("registry-held");
    const account = await within(root, async ({ registry }) => enrolledIn(registry));
    const holder = Bun.spawn([process.execPath, "-e", holding], { env: { ...process.env, REGISTRY: registryFile(root) }, stdout: "pipe", stderr: "inherit" });
    await holder.stdout.getReader().read();
    await within(root, async ({ registry }) => expect((await rowsOf(registry)).map((row) => row.account)).toEqual([account]));
    expect(await holder.exited).toBe(0);
  });

  test("a publication that writes nothing names its reason", async () => {
    await within(scratch("registry-void"), async ({ registry }) => {
      const account = await enrolledIn(registry);
      const before = await rowsOf(registry);
      const seen = [await Effect.runPromise(registry.enrol(account, "other", "several")), await Effect.runPromise(registry.connect(account, 2, "several")), await Effect.runPromise(registry.connect(freshSelector(), 1, "several"))];
      expect({ seen, rows: await rowsOf(registry) }).toEqual({
        seen: [
          { _tag: "Void", reason: "exists" },
          { _tag: "Void", reason: "number" },
          { _tag: "Void", reason: "absent" },
        ],
        rows: before,
      });
    });
  });

  test.each([
    ["placement", "cloud"],
    ["state", "resting"],
  ])("an account whose stored %s this version does not know is unsupported, inactive and unchanged", async (column, value) => {
    const root = scratch("registry-unsupported");
    const account = await within(root, async ({ registry }) => enrolledIn(registry));
    const db = new Database(registryFile(root));
    db.exec(`UPDATE account SET ${column} = '${value}'`);
    db.close();
    await within(root, async ({ registry, source }) => {
      const before = await rowsOf(registry);
      const [paused, connected] = [await Effect.runPromise(registry.apply(account, { _tag: "Pause" })), await Effect.runPromise(registry.connect(account, 1, "several"))];
      expect({ states: (await Effect.runPromise(source.known)).map(({ state }) => state), current: await Effect.runPromise(source.current), paused, connected, rows: await rowsOf(registry) }).toEqual({
        states: ["unsupported"],
        current: [],
        paused: { _tag: "Absent" },
        connected: { _tag: "Void", reason: "absent" },
        rows: before,
      });
    });
  });

  test("writes a good probe only when it removes a 401", async () => {
    await within(scratch("registry-silent"), async ({ registry }) => {
      const account = await enrolledIn(registry);
      const seen = await Effect.runPromise(
        Effect.gen(function* () {
          const subscribed = yield* Deferred.make<void>();
          const collected = yield* registry.changes.pipe(
            Stream.tap(() => Deferred.succeed(subscribed, undefined)),
            Stream.take(3),
            Stream.runCollect,
            Effect.forkChild,
          );
          yield* Deferred.await(subscribed);
          const good = registry.apply(account, { _tag: "SignedInSeen", connection: 1 });
          const answers = [yield* good, yield* good];
          yield* registry.apply(account, { _tag: "UnauthorizedSeen", connection: 1, at: 5 });
          return { answers: [...answers, yield* good].map((step) => step._tag), rows: yield* Fiber.join(collected) };
        }),
      );
      expect({ answers: seen.answers, times: [...seen.rows].map(([row]) => (row?.held !== undefined && "unauthorizedAt" in row.held ? row.held.unauthorizedAt : "none")) }).toEqual({ answers: ["Unchanged", "Unchanged", "Moved"], times: [undefined, 5, undefined] });
    });
  });

  test("publishes an account that joins, pauses and leaves, and stays silent when only its sign-in changes", async () => {
    await within(scratch("registry-changes"), async ({ registry, source }) => {
      const account = freshSelector();
      const seen = await Effect.runPromise(
        Effect.gen(function* () {
          const subscribed = yield* Deferred.make<void>();
          const collected = yield* source.changes.pipe(
            Stream.tap(() => Deferred.succeed(subscribed, undefined)),
            Stream.take(4),
            Stream.runCollect,
            Effect.forkChild,
          );
          yield* Deferred.await(subscribed);
          yield* registry.enrol(account, integration, "one");
          yield* registry.apply(account, { _tag: "SignedOutSeen", connection: 1 });
          yield* registry.apply(account, { _tag: "Pause" });
          yield* registry.apply(account, { _tag: "Disconnect" });
          return yield* Fiber.join(collected);
        }),
      );
      expect([...seen].map((rows) => rows.map(({ account: named, paused }) => [named === account, paused]))).toEqual([[], [[true, false]], [[true, true]], []]);
    });
  });
});

describe("an engine over the registry", () => {
  test("lists after each start the accounts that joined before, each with its number, one that left included", async () => {
    const root = scratch("registry-engine");
    const [first, second] = await within(root, async ({ registry }) => {
      const joined = [await enrolledIn(registry), await enrolledIn(registry)] as const;
      await Effect.runPromise(Effect.andThen(registry.apply(joined[0], { _tag: "Disconnect" }), registry.apply(joined[1], { _tag: "SignedOutSeen", connection: 1 })));
      return joined;
    });
    const listed = async () => {
      const target = testEndpoint(scratch("registry-endpoint"));
      const engine = runDaemon(platformAt(root).place, target);
      await engine.announced;
      try {
        return await callAction(target, "account list", {});
      } finally {
        await engine.stop();
      }
    };
    const expected = {
      accounts: [
        { selector: first, label: `${integration} 1`, integration, executionPlacement: "device", state: "disconnected", integrationInstalled: false },
        { selector: second, label: `${integration} 2`, integration, executionPlacement: "device", state: "signedOut", integrationInstalled: false },
      ],
    };
    expect([await listed(), await listed()]).toEqual([expected, expected]);
  });

  test("refuses a Save of an assistant's access while the accounts cannot be read, and leaves the access as it was", async () => {
    const root = scratch("registry-save");
    fs.writeFileSync(registryFile(root), "no registry, ".repeat(400));
    const target = testEndpoint(scratch("registry-save-endpoint"));
    const engine = runDaemon(platformAt(root).place, target);
    await engine.announced;
    try {
      const access = async () => decodeAccess(await callAction(target, "client access", { principal: { entry: "stdio", profile: "default" } }));
      const { grant, revision } = await access();
      const lowered = { grant: { ...grant, selection: { kind: "allAccounts" as const, defaultLevel: "read" as const } }, expectedRevision: revision, edit: noEdit };
      const saved = await callAction(target, "client grant", lowered).then(
        () => "saved",
        (error: { readonly _tag: string }) => error._tag,
      );
      expect({ saved, after: await access() }).toEqual({ saved: "StoreRefused", after: { grant, revision } });
    } finally {
      await engine.stop();
    }
  });

  test("keeps the account and its tools while the key service is locked, and answers a call with StoreLocked before any browser", async () => {
    const root = scratch("registry-locked");
    const account = await within(root, async ({ registry }) => enrolledIn(registry));
    await seedAccounts(root, [account]);
    const site = fixtureSite();
    const { lease, acquired } = scriptedLease(() => Effect.succeed(site.executor));
    const recipes = Layer.succeed(Recipes)({ ids: () => [...fixtureRecipes.keys()], of: (named) => Option.fromUndefinedOr(fixtureRecipes.get(named)), logoOf: () => Option.some(fixtureLogo) });
    const seen = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const services = yield* Layer.build(
            layerPlatformDispatcher.pipe(
              Layer.provideMerge(Layer.merge(layerAccounts, layerSettings)),
              Layer.provideMerge(Layer.mergeAll(layerRegistered, recipes, Layer.succeed(AccountLease)(lease)).pipe(Layer.provideMerge(platformAt(root, { unavailable: () => true }).platform), Layer.provide(layerAccountRegistry(root)))),
              Layer.provide(Layer.succeed(Unicode)(unicode)),
            ),
          );
          const { accounts } = yield* Effect.provideContext(listAccounts, Context.add(services, Principal, owner));
          const tools = yield* Context.get(services, PlatformTools).current;
          const call = yield* Effect.result(Context.get(services, PlatformDispatcher).call({ tool: "whoami", account, input: {}, controls: {} }, owner));
          return { states: accounts.map(({ selector, state }) => [selector, state]), listed: tools.some(({ name }) => name === "whoami"), call: Result.isFailure(call) ? call.failure._tag : "answered" };
        }),
      ),
    );
    expect({ ...seen, acquired: acquired(), requests: site.requests() }).toEqual({ states: [[account, "active"]], listed: true, call: "StoreLocked", acquired: [], requests: [] });
  });
});
