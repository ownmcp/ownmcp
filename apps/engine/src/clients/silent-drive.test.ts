import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { Effect, Fiber, Option, Result, Schedule } from "effect";
import { bytesOf, configuratorIn, connectIn, definition, destinationIn, type Options, prepareDirectory, type Root, rootIn } from "../../test/configurator-fixture.ts";
import { driveAt } from "../../test/silent-drive.ts";
import type { Configurator, Point } from "./configurator.ts";

const codex = definition("codex-cli");

const request = { client: codex, profile: "codex-cli" };

const shown = ({ registration }: Configurator) => registration(codex, { chosen: "codex-cli", find: () => Effect.succeed(Option.some({})) });

const answerOf = <A extends { readonly state: string }, E extends { readonly _tag: string }>(work: Effect.Effect<A, E>) => Effect.map(Effect.result(work), (result) => (Result.isSuccess(result) ? result.success.state : result.failure._tag));

const settled = (configurator: Configurator) =>
  shown(configurator).pipe(
    Effect.repeat({ until: ({ state }) => state !== "not_answering", schedule: Schedule.spaced("10 millis") }),
    Effect.timeout("4 seconds"),
    Effect.map(({ state }) => state),
    Effect.orDie,
  );

const onDrive = () => {
  const where = rootIn("silent-drive");
  prepareDirectory(where, codex);
  const file = destinationIn(where, codex);
  const drive = driveAt(path.dirname(file));
  const life = <A, E>(use: (configurator: Configurator) => Effect.Effect<A, E>, options: Options = {}) => Effect.runPromise(Effect.scoped(Effect.flatMap(configuratorIn(where, { reach: drive.reach(), ...options }), (configurator) => Effect.andThen(configurator.reconcile, use(configurator)))));
  const stopAt = (point: Point) => ({ reached: (at: Point) => (at === point ? drive.stop : Effect.void) });
  return { where, file, drive, life, stopAt };
};

const entryIn = (file: string) => (bytesOf(file) ?? "").includes("ownmcp");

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
});
