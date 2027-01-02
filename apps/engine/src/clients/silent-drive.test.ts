import { describe, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { Effect, Fiber, Option, Result, Schedule } from "effect";
import { bytesOf, configuratorIn, connectIn, definition, destinationIn, installVendor, type Options, prepareDirectory, type Root, rootIn, vendorCalls, type VendorClient } from "../../test/configurator-fixture.ts";
import { stopPid } from "../../test/harness.ts";
import { driveAt } from "../../test/silent-drive.ts";
import { system } from "../system.ts";
import type { Configurator, Point } from "./configurator.ts";
import { copiesOf } from "./layer.ts";
import type { Reach } from "./reach.ts";

const codex = definition("codex-cli");

const request = { client: codex, profile: "codex-cli" };

const shown = ({ registration }: Configurator) => registration(codex, { chosen: "codex-cli", find: () => Effect.succeed(Option.some({})) });

const answerOf = <A extends { readonly state: string }, E extends { readonly _tag: string }>(work: Effect.Effect<A, E>) => Effect.map(Effect.result(work), (result) => (Result.isSuccess(result) ? result.success.state : result.failure._tag));

const settledFrom = (configurator: Configurator) =>
  shown(configurator).pipe(
    Effect.repeat({ until: ({ state }) => state !== "not_answering", schedule: Schedule.spaced("10 millis") }),
    Effect.timeout("4 seconds"),
    Effect.orDie,
  );

const settled = (configurator: Configurator) => Effect.map(settledFrom(configurator), ({ state }) => state);

const onDrive = () => {
  const where = rootIn("silent-drive");
  prepareDirectory(where, codex);
  const file = destinationIn(where, codex);
  const drive = driveAt(path.dirname(file));
  const life = <A, E>(use: (configurator: Configurator) => Effect.Effect<A, E>, options: Options = {}) => Effect.runPromise(Effect.scoped(Effect.flatMap(configuratorIn(where, { reach: drive.reach(), ...options }), (configurator) => Effect.andThen(configurator.reconcile, use(configurator)))));
  const stopAt = (point: Point) => ({ reached: (at: Point) => (at === point ? drive.stop : Effect.void) });
  return { where, file, drive, life, stopAt };
};

const away = {
  "is not mounted": () => undefined,
  "answers with an error": (folder: string) => fs.symlinkSync(folder, folder),
};

type Away = keyof typeof away;

const isAway: ReadonlyArray<Away> = system === "win32" ? ["is not mounted"] : ["is not mounted", "answers with an error"];

const takenAway = (file: string, how: Away) =>
  Effect.sync(() => {
    const folder = path.dirname(file);
    fs.renameSync(folder, `${folder}.away`);
    away[how](folder);
    return Effect.sync(() => {
      fs.rmSync(folder, { force: true });
      fs.renameSync(`${folder}.away`, folder);
    });
  });

const eventually = (isTrue: () => boolean) => Effect.sync(isTrue).pipe(Effect.repeat({ until: (is) => is, schedule: Schedule.spaced("10 millis") }), Effect.timeoutOption("8 seconds"));

const entryIn = (file: string) => (bytesOf(file) ?? "").includes("ownmcp");

const hangingIn = (where: Root): ReadonlyArray<number> =>
  (bytesOf(vendorCalls(where)) ?? "").split("\n").slice(0, -1).flatMap((line): ReadonlyArray<number> => JSON.parse(line).pids ?? []);

const leftovers = ({ where, file }: { readonly where: Root; readonly file: string }) => fs.readdirSync(path.dirname(destinationIn(where, codex))).filter((name) => name !== path.basename(file));

describe("a settings folder that does not answer", () => {
  test("an undo ends with an error, says on the page what waits, and takes the entry out once the folder answers", async () => {
    const at = onDrive();
    const { file, drive, life } = at;
    const seen = await life((configurator) =>
      Effect.gen(function* () {
        yield* configurator.connect(request);
        yield* drive.stop;
        const undo = yield* answerOf(configurator.undo({ client: codex }));
        const [waits, kept] = [yield* shown(configurator), entryIn(file)];
        yield* drive.answer;
        return { undo, waits, kept, then: yield* settled(configurator), entry: entryIn(file) };
      }),
    );
    expect({ ...seen, leftovers: leftovers(at) }).toEqual({ undo: "ConfigUnreadable", waits: { state: "not_answering", waits: "undo", destination: file }, kept: true, then: "absent", entry: false, leftovers: [] });
  });

  test("a start ends while an undo still waits, and the undo ends after the folder answers", async () => {
    const { file, drive, life } = onDrive();
    await life(({ connect, undo }) => Effect.gen(function* () {
      yield* connect(request);
      yield* drive.stop;
      yield* answerOf(undo({ client: codex }));
    }));
    const seen = await life((configurator) =>
      Effect.gen(function* () {
        const { state } = yield* shown(configurator);
        const kept = entryIn(file);
        yield* drive.answer;
        return { state, kept, then: yield* settled(configurator), entry: entryIn(file) };
      }),
    );
    expect(seen).toEqual({ state: "not_answering", kept: true, then: "absent", entry: false });
  });

  test("the page tells a connection also while the helper takes longer than a second to start", async () => {
    const { life, drive } = onDrive();
    await life(({ connect }) => connect(request));
    expect(await life(shown, { reach: drive.reach(40, 1200) })).toEqual({ state: "valid", profile: "codex-cli" });
  });

  test("a start asks for the folder of every open connect before one of them has answered", async () => {
    const where = rootIn("silent-start");
    const clients = [codex, definition("claude-code")];
    const crash = (point: Point) => (point === "connect:recorded" ? Effect.die(new Error("crash")) : Effect.void);
    for (const client of clients) {
      prepareDirectory(where, client);
      await expect(connectIn(where, client.id, { reached: crash })).rejects.toThrow("crash");
    }
    const drive = driveAt(where.root);
    const folders = clients.map((client) => path.dirname(destinationIn(where, client)));
    const areAsked = () => folders.every((folder) => drive.asked.includes(folder));
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          yield* drive.stop;
          const { reconcile } = yield* configuratorIn(where, { reach: drive.reach(60_000) });
          const start = yield* Effect.forkScoped(reconcile);
          yield* Effect.sync(areAsked).pipe(Effect.repeat({ until: (all) => all, schedule: Schedule.spaced("10 millis") }), Effect.timeout("4 seconds"));
          yield* drive.answer;
          yield* Fiber.join(start);
        }),
      ),
    );
  });

  test("a start does not wait for the program that ends an undo", async () => {
    const { drive, life } = onDrive();
    await life(({ connect, undo }) =>
      Effect.gen(function* () {
        yield* connect(request);
        yield* drive.stop;
        yield* answerOf(undo({ client: codex }));
      }),
    );
    await Effect.runPromise(drive.answer);
    expect(await life(shown, { qualifies: () => Effect.never })).toEqual(expect.objectContaining({ state: "not_answering", waits: "undo" }));
  });

  test("a connect that is refused while an undo waits leaves the undo standing, and one after it connects", async () => {
    const { file, drive, life } = onDrive();
    const seen = await life((configurator) =>
      Effect.gen(function* () {
        yield* configurator.connect(request);
        yield* drive.stop;
        yield* answerOf(configurator.undo({ client: codex }));
        const refused = yield* answerOf(configurator.connect(request));
        yield* drive.answer;
        const connect = yield* answerOf(configurator.connect(request));
        return { refused, connect, state: yield* settled(configurator), entry: entryIn(file) };
      }),
      { reached: (point) => (point === "undo:intent" ? Effect.sleep(80) : Effect.void) },
    );
    expect(seen).toEqual({ refused: "ConfigUnreadable", connect: "applied", state: "valid", entry: true });
  });

  test.each([
    { first: ["codex-cli"], second: ["work"] },
    { first: undefined, second: ["work"] },
    { first: ["work"], second: undefined },
  ])("an undo for $first and one for $second both count once the folder answers", async ({ first, second }) => {
    const only = (profiles: ReadonlyArray<string> | undefined) => (profiles === undefined ? {} : { onlyOn: profiles });
    const { file, drive, life } = onDrive();
    const seen = await life((configurator) =>
      Effect.gen(function* () {
        yield* configurator.connect(request);
        yield* drive.stop;
        yield* answerOf(configurator.undo({ client: codex, ...only(first) }));
        yield* answerOf(configurator.undo({ client: codex, ...only(second) }));
        yield* drive.answer;
        return { state: yield* settled(configurator), entry: entryIn(file) };
      }),
    );
    expect(seen).toEqual({ state: "absent", entry: false });
  });

  test("an undo while a connect waits takes the entry of that connect out", async () => {
    const at = onDrive();
    const { file, drive, life, stopAt } = at;
    const seen = await life(
      (configurator) =>
        Effect.gen(function* () {
          const connect = yield* answerOf(configurator.connect(request));
          const waits = yield* shown(configurator);
          const undo = yield* answerOf(configurator.undo({ client: codex }));
          const then = yield* shown(configurator);
          const written = entryIn(file);
          yield* drive.answer;
          return { connect, waits, undo, then, written, state: yield* settled(configurator), entry: entryIn(file) };
        }),
      stopAt("connect:linked"),
    );
    const waiting = { state: "not_answering", destination: file } as const;
    expect({ ...seen, leftovers: leftovers(at) }).toEqual({ connect: "ConfigUnreadable", waits: { ...waiting, waits: "connect" }, undo: "ConfigUnreadable", then: { ...waiting, waits: "undo" }, written: true, state: "absent", entry: false, leftovers: [] });
  });

  test("a connect whose entry was written before the folder went silent counts once it answers", async () => {
    const { file, drive, life, stopAt } = onDrive();
    const seen = await life(
      (configurator) =>
        Effect.gen(function* () {
          const connect = yield* answerOf(configurator.connect(request));
          yield* drive.answer;
          return { connect, state: yield* settled(configurator), entry: entryIn(file), again: yield* answerOf(configurator.connect(request)) };
        }),
      stopAt("connect:linked"),
    );
    expect(seen).toEqual({ connect: "ConfigUnreadable", state: "valid", entry: true, again: "already_registered" });
  });

  test("a connect to a folder that is silent from the start leaves nothing open", async () => {
    const { file, drive, life } = onDrive();
    const seen = await life((configurator) =>
      Effect.gen(function* () {
        yield* drive.stop;
        const refused = yield* answerOf(configurator.connect(request));
        const { state } = yield* shown(configurator);
        yield* drive.answer;
        return { refused, state, connect: yield* answerOf(configurator.connect(request)), entry: entryIn(file) };
      }),
    );
    expect(seen).toEqual({ refused: "ConfigUnreadable", state: "unknown", connect: "applied", entry: true });
  });

  test.each([
    ["codex-cli", "silent"],
    ["codex-cli", "healthy"],
    ["claude-code", "silent"],
    ["claude-code", "healthy"],
  ] as const)("an undo is kept when OwnMCP ends while %s hangs, and the next start with a %s folder takes the entry out", async (id, folder) => {
    const where = rootIn(`silent-end-${id}`);
    const client = definition(id);
    prepareDirectory(where, client);
    installVendor(where, id);
    const file = destinationIn(where, client);
    fs.writeFileSync(file, id === "codex-cli" ? 'model = "x"\n' : '{"theme":"dark"}');
    const drive = driveAt(path.dirname(file));
    const life = <A, E>(use: (configurator: Configurator) => Effect.Effect<A, E>) =>
      Effect.runPromise(Effect.scoped(Effect.flatMap(configuratorIn(where, { reach: drive.reach(), retryAfter: 20, qualifies: (_, operation) => Effect.succeed(operation === "vendorWrite") }), (configurator) => Effect.andThen(configurator.reconcile, use(configurator)))));
    await life(({ connect }) => connect({ client, profile: id }));
    installVendor(where, id, { fault: "hangs" });
    fs.rmSync(vendorCalls(where), { force: true });
    await life(({ undo }) =>
      Effect.gen(function* () {
        const clicked = yield* Effect.forkChild(undo({ client }));
        yield* eventually(() => hangingIn(where).length > 0);
        yield* drive.stop;
        yield* Fiber.interrupt(clicked);
      }),
    );
    const hanging = hangingIn(where);
    const end = async () => {
      for (const pid of hanging) await stopPid(pid);
    };
    if (system === "win32") await end();
    installVendor(where, id);
    if (folder === "healthy") await Effect.runPromise(drive.answer);
    const seen = await life(({ registration }) =>
      Effect.gen(function* () {
        const page = Effect.map(registration(client, { chosen: id, find: () => Effect.succeed(Option.some({})) }), ({ state }) => state);
        const first = yield* page;
        const kept = entryIn(file);
        yield* drive.answer;
        const then = yield* page.pipe(Effect.repeat({ until: (state) => state !== "not_answering", schedule: Schedule.spaced("20 millis") }), Effect.timeout("15 seconds"));
        return { hanging: hanging.length, first, kept, then, entry: entryIn(file) };
      }),
    );
    await end();
    expect(seen).toEqual({ hanging: 2, first: "not_answering", kept: true, then: "absent", entry: false });
  });

  test.skipIf(system === "win32")("missing rights are no silent folder while an undo waits, and the entry goes once the rights are back", async () => {
    const { file, drive, life } = onDrive();
    const seen = await life(
      (configurator) =>
        Effect.gen(function* () {
          yield* configurator.connect(request);
          yield* drive.stop;
          yield* answerOf(configurator.undo({ client: codex }));
          fs.chmodSync(file, 0o000);
          yield* drive.answer;
          const without = yield* settled(configurator);
          fs.chmodSync(file, 0o600);
          yield* eventually(() => !entryIn(file));
          return { without, then: yield* settled(configurator), entry: entryIn(file) };
        }),
      { retryAfter: 20 },
    );
    expect(seen).toEqual({ without: "unknown", then: "absent", entry: false });
  });

  test("an entry that somebody changed meanwhile stays, and the page says that it changed", async () => {
    const { file, drive, life } = onDrive();
    const seen = await life((configurator) =>
      Effect.gen(function* () {
        yield* configurator.connect(request);
        yield* drive.stop;
        yield* answerOf(configurator.undo({ client: codex }));
        const changed = (bytesOf(file) ?? "").replace("ownmcp-stdio", "another-program");
        fs.writeFileSync(file, changed);
        yield* drive.answer;
        return { state: yield* settled(configurator), isKept: bytesOf(file) === changed };
      }),
    );
    expect(seen).toEqual({ state: "changed", isKept: true });
  });

  test.each(isAway)("an undo still waits while the drive %s, and takes the entry out once it is back", async (how) => {
    const { file, drive, life } = onDrive();
    const seen = await life(
      (configurator) =>
        Effect.gen(function* () {
          yield* configurator.connect(request);
          yield* drive.stop;
          yield* answerOf(configurator.undo({ client: codex }));
          const back = yield* takenAway(file, how);
          yield* drive.answer;
          yield* Effect.sleep(60);
          const { state } = yield* shown(configurator);
          yield* back;
          return { state, then: yield* settled(configurator), entry: entryIn(file) };
        }),
      { retryAfter: 20 },
    );
    expect(seen).toEqual({ state: "not_answering", then: "absent", entry: false });
  });

  test.each(isAway)("a start while the drive %s keeps the undo waiting", async (how) => {
    const { file, drive, life } = onDrive();
    await life(({ connect, undo }) => Effect.gen(function* () {
      yield* connect(request);
      yield* drive.stop;
      yield* answerOf(undo({ client: codex }));
    }));
    await Effect.runPromise(drive.answer);
    const back = await Effect.runPromise(takenAway(file, how));
    const seen = await life(
      (configurator) =>
        Effect.gen(function* () {
          const { state } = yield* shown(configurator);
          yield* back;
          return { state, then: yield* settled(configurator), entry: entryIn(file) };
        }),
      { retryAfter: 20 },
    );
    expect(seen).toEqual({ state: "not_answering", then: "absent", entry: false });
  });

  test.each([
    { code: "ENOTCONN", state: "not_answering" },
    { code: "ENOSPC", state: "valid" },
  ])("a connect that meets $code after the entry was written leaves the page at $state", async ({ code, state }) => {
    const { file, life } = onDrive();
    const { rmSync } = fs;
    const broken = spyOn(fs, "rmSync").mockImplementation((target, options) => {
      if (path.dirname(String(target)) === path.dirname(file)) throw Object.assign(new Error(code), { code, syscall: "rm" });
      rmSync(target, options);
    });
    const seen = await life(
      (configurator) =>
        Effect.gen(function* () {
          yield* Effect.exit(configurator.connect(request));
          const during = yield* shown(configurator);
          broken.mockRestore();
          return { state: during.state, then: yield* settled(configurator), entry: entryIn(file) };
        }),
      { retryAfter: 20 },
    ).finally(() => broken.mockRestore());
    expect(seen).toEqual({ state, then: "valid", entry: true });
  });

  test("another undo or connect goes on at once when the drive is back, and says that it cannot read the settings before", async () => {
    const { file, drive, life } = onDrive();
    const seen = await life(
      (configurator) =>
        Effect.gen(function* () {
          yield* configurator.connect(request);
          yield* drive.stop;
          yield* answerOf(configurator.undo({ client: codex }));
          const aside = `${file}.aside`;
          fs.renameSync(file, aside);
          fs.mkdirSync(file);
          yield* drive.answer;
          const before = [yield* answerOf(configurator.undo({ client: codex })), yield* answerOf(configurator.connect(request))];
          fs.rmdirSync(file);
          fs.renameSync(aside, file);
          return { before, undo: yield* answerOf(configurator.undo({ client: codex })), entry: entryIn(file), connect: yield* answerOf(configurator.connect(request)) };
        }),
      { retryAfter: 60_000 },
    );
    expect(seen).toEqual({ before: ["ConfigUnreadable", "ConfigUnreadable"], undo: "already_absent", entry: false, connect: "applied" });
  });

  test("a click finds another drive under the same path, for a waiting undo and for the settings of every program", async () => {
    const { file, drive, life } = onDrive();
    const seen = await life(
      (configurator) =>
        Effect.gen(function* () {
          yield* configurator.connect(request);
          yield* drive.stop;
          const silent = yield* configurator.profilesIn(codex);
          yield* drive.replace;
          const found = yield* configurator.profilesIn(codex);
          yield* drive.stop;
          yield* answerOf(configurator.undo({ client: codex }));
          yield* drive.replace;
          return { silent: silent.unread, found: found.named, undo: yield* answerOf(configurator.undo({ client: codex })), entry: entryIn(file) };
        }),
      { retryAfter: 60_000 },
    );
    expect(seen).toEqual({ silent: true, found: ["codex-cli"], undo: "already_absent", entry: false });
  });

  test("an undo that the user repeats ends when the folder is gone for good", async () => {
    const { file, drive, life } = onDrive();
    const seen = await life(
      (configurator) =>
        Effect.gen(function* () {
          yield* configurator.connect(request);
          yield* drive.stop;
          yield* answerOf(configurator.undo({ client: codex }));
          fs.rmSync(path.dirname(file), { recursive: true });
          yield* drive.answer;
          return { undo: yield* answerOf(configurator.undo({ client: codex })), state: yield* settled(configurator) };
        }),
      { retryAfter: 60_000 },
    );
    expect(seen).toEqual({ undo: "already_absent", state: "absent" });
  });

  test("a drive that goes silent again while a waiting undo ends keeps it waiting", async () => {
    const { file, drive, life } = onDrive();
    let stops = 0;
    const seen = await life(
      (configurator) =>
        Effect.gen(function* () {
          yield* configurator.connect(request);
          yield* drive.stop;
          yield* answerOf(configurator.undo({ client: codex }));
          stops = 1;
          yield* drive.answer;
          yield* Effect.sync(() => stops).pipe(Effect.repeat({ until: (left) => left === 0, schedule: Schedule.spaced("10 millis") }), Effect.timeout("4 seconds"), Effect.orDie);
          yield* Effect.sleep(120);
          const [{ state }, kept] = [yield* shown(configurator), entryIn(file)];
          yield* drive.answer;
          return { state, kept, then: yield* settled(configurator), entry: entryIn(file) };
        }),
      { retryAfter: 20, reached: (point) => Effect.suspend(() => (point === "undo:intent" && stops > 0 ? Effect.andThen(drive.stop, Effect.sync(() => void (stops -= 1))) : Effect.void)) },
    );
    expect(seen).toEqual({ state: "not_answering", kept: true, then: "absent", entry: false });
  });

  test.each(["codex-cli", "claude-code"] as const)("an undo waits when the folder goes silent while %s removes the entry", async (id: VendorClient) => {
    const where = rootIn(`silent-${id}`);
    const client = definition(id);
    prepareDirectory(where, client);
    installVendor(where, id);
    const file = destinationIn(where, client);
    fs.writeFileSync(file, id === "codex-cli" ? 'model = "x"\n' : '{"theme":"dark"}');
    const drive = driveAt(path.dirname(file));
    const base = drive.reach();
    let isArmed = false;
    const answers: Reach["answers"] = (each) => Effect.suspend(() => (isArmed && fs.existsSync(vendorCalls(where)) ? Effect.andThen(drive.stop, base.answers(each)) : base.answers(each)));
    const seen = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const configurator = yield* configuratorIn(where, { reach: { ...base, answers }, qualifies: (_, operation) => Effect.succeed(operation === "vendorWrite"), retryAfter: 20 });
          const registered = Effect.map(configurator.registration(client, { chosen: id, find: () => Effect.succeed(Option.some({})) }), ({ state }) => state);
          const connect = yield* answerOf(configurator.connect({ client, profile: id }));
          installVendor(where, id, { fault: "lies" });
          fs.rmSync(vendorCalls(where), { force: true });
          isArmed = true;
          const undo = yield* answerOf(configurator.undo({ client }));
          const waits = yield* registered;
          isArmed = false;
          installVendor(where, id);
          yield* drive.answer;
          const then = yield* registered.pipe(Effect.repeat({ until: (state) => state !== "not_answering", schedule: Schedule.spaced("20 millis") }), Effect.timeout("15 seconds"));
          return { connect, undo, waits, then, entry: entryIn(file) };
        }),
      ),
    );
    expect(seen).toEqual({ connect: "applied", undo: "ConfigUnreadable", waits: "not_answering", then: "absent", entry: false });
  }, 30_000);

  const throughProgram = () => {
    const where = rootIn("silent-late");
    prepareDirectory(where, codex);
    installVendor(where, "codex-cli");
    const file = destinationIn(where, codex);
    fs.writeFileSync(file, 'model = "x"\n');
    const run = <A, E>(options: Options, use: (configurator: Configurator) => Effect.Effect<A, E>) => Effect.runPromise(Effect.scoped(Effect.flatMap(configuratorIn(where, { retryAfter: 40, ...options }), use)));
    return { where, file, run };
  };

  test.each([
    { fails: 1, then: "absent", entry: false, tries: 2 },
    { fails: 99, then: "valid", entry: true, tries: 4 },
  ])("a late undo asks the program again when it failed $fails times, and ends after $tries tries", async ({ fails, then, entry, tries }) => {
    const { file, run } = throughProgram();
    const drive = driveAt(path.dirname(file));
    let isLate = false;
    let tried = 0;
    const seen = await run(
      { reach: drive.reach(), qualifies: (_, operation) => Effect.sync(() => operation === "vendorWrite" && (!isLate || (tried += 1) > fails)) },
      (configurator) =>
        Effect.gen(function* () {
          yield* configurator.connect(request);
          yield* drive.stop;
          yield* answerOf(configurator.undo({ client: codex }));
          isLate = true;
          yield* drive.answer;
          yield* eventually(() => tried >= tries && entryIn(file) === entry);
          yield* Effect.sleep(200);
          const { state } = yield* shown(configurator);
          return { state, entry: entryIn(file), tried };
        }),
    );
    expect(seen).toEqual({ state: then, entry, tried: tries });
  }, 20_000);

  test("a click between two tries of a late undo tells the person what to remove", async () => {
    const { file, run } = throughProgram();
    const drive = driveAt(path.dirname(file));
    let isLate = false;
    const seen = await run(
      { reach: drive.reach(), retryAfter: 60_000, qualifies: (_, operation) => Effect.sync(() => operation === "vendorWrite" && !isLate) },
      (configurator) =>
        Effect.gen(function* () {
          yield* configurator.connect(request);
          yield* drive.stop;
          yield* answerOf(configurator.undo({ client: codex }));
          isLate = true;
          yield* drive.answer;
          const { state } = yield* settledFrom(configurator);
          return { state, undo: yield* answerOf(configurator.undo({ client: codex })) };
        }),
    );
    expect(seen).toEqual({ state: "valid", undo: "client_managed" });
  });

  test("an undo on a drive that was replaced also finds the program on that drive", async () => {
    const { where, file, run } = throughProgram();
    const drive = driveAt(where.surroundings.roots.home ?? "");
    const reach = drive.reach();
    const copies = copiesOf(system, where.surroundings, codex, reach);
    const seen = await run(
      { reach, retryAfter: 60_000, qualifies: (_, operation) => (operation === "vendorWrite" ? Effect.map(copies, ({ length }) => length > 0) : Effect.succeed(false)) },
      (configurator) =>
        Effect.gen(function* () {
          yield* configurator.connect(request);
          yield* drive.stop;
          yield* copies;
          yield* answerOf(configurator.undo({ client: codex }));
          yield* drive.replace;
          return { undo: yield* answerOf(configurator.undo({ client: codex })), entry: entryIn(file) };
        }),
    );
    expect(seen).toEqual({ undo: "already_absent", entry: false });
  });

  test("a late undo on a drive that was replaced looks for the program there before its own next look", async () => {
    const { where, file, run } = throughProgram();
    const drive = driveAt(where.surroundings.roots.home ?? "");
    const reach = drive.reach(40, 0, 100);
    const copies = copiesOf(system, where.surroundings, codex, reach);
    const seen = await run(
      { reach, retryAfter: 20, qualifies: (_, operation) => (operation === "vendorWrite" ? Effect.map(copies, ({ length }) => length > 0) : Effect.succeed(false)) },
      (configurator) =>
        Effect.gen(function* () {
          yield* configurator.connect(request);
          yield* drive.stop;
          yield* copies;
          yield* Effect.sleep(200);
          yield* answerOf(configurator.undo({ client: codex }));
          yield* Effect.sleep(150);
          yield* drive.replace;
          yield* eventually(() => !entryIn(file));
          return entryIn(file);
        }),
    );
    expect(seen).toBe(false);
  });

  test("a full disk while a waiting connect ends is not told as a silent folder", async () => {
    const { file, drive, life, stopAt } = onDrive();
    const { rmSync } = fs;
    let isFull = true;
    let isTidied = false;
    const full = spyOn(fs, "rmSync").mockImplementation((target, options) => {
      const isBeside = path.dirname(String(target)) === path.dirname(file);
      if (isBeside && isFull) throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC", syscall: "rm" });
      rmSync(target, options);
      isTidied ||= isBeside;
    });
    const seen = await life(
      (configurator) =>
        Effect.gen(function* () {
          yield* answerOf(configurator.connect(request));
          const before = yield* shown(configurator);
          yield* drive.answer;
          const { state } = yield* settledFrom(configurator);
          isFull = false;
          yield* eventually(() => isTidied);
          return { before: before.state, state, again: yield* answerOf(configurator.connect(request)) };
        }),
      { retryAfter: 20, ...stopAt("connect:linked") },
    ).finally(() => full.mockRestore());
    expect(seen).toEqual({ before: "not_answering", state: "valid", again: "already_registered" });
  });

  test.skipIf(system === "win32")("an undo ends although the program does not die", async () => {
    const { where, run } = throughProgram();
    const seen = await run(
      { vendorWait: 3000, qualifies: (_, operation) => Effect.succeed(operation === "vendorWrite") },
      (configurator) =>
        Effect.gen(function* () {
          yield* configurator.connect(request);
          installVendor(where, "codex-cli", { fault: "hangs" });
          const { kill } = process;
          const alive: Array<number> = [];
          const deaf = spyOn(process, "kill").mockImplementation((pid) => {
            alive.push(pid);
            return true;
          });
          const undo = yield* Effect.timeoutOption(answerOf(configurator.undo({ client: codex })), "9 seconds");
          deaf.mockRestore();
          for (const pid of alive) kill.call(process, pid, "SIGKILL");
          return { undo: Option.getOrUndefined(undo), alive: alive.length };
        }),
    );
    expect(seen).toEqual({ undo: "client_managed", alive: 1 });
  }, 20_000);

  test("a program in a silent folder is not looked at", async () => {
    const where = rootIn("silent-program");
    installVendor(where, "codex-cli");
    const base = driveAt(where.root);
    const copies = () => Effect.runPromise(copiesOf(system, where.surroundings, codex, base.reach()));
    const before = (await copies()).length;
    await Effect.runPromise(base.stop);
    expect({ before, silent: await copies() }).toEqual({ before: 1, silent: [] });
  });
});
