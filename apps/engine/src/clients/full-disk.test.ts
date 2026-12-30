import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { alias, launchOf } from "@ownmcp.dev/actions/clients";
import { Context, Effect, Layer, References, Result } from "effect";
import { claudeOn, configuratorIn, definition, destinationIn, installationOf, installExtension, prepareDirectory, privateOnWindows, type Root, rootAt } from "../../test/configurator-fixture.ts";
import { type Disk, onDisk, onVolume } from "../../test/full-disk.ts";
import { scratch } from "../../test/harness.ts";
import { system } from "../system.ts";
import { bundleIn } from "./bundle.ts";
import { ClientConfigurator, type Point } from "./configurator.ts";
import { installationIn } from "./installation.ts";
import { openJournal } from "./journal.ts";
import { journalIn, layerClientConfigurator, osUserOf } from "./layer.ts";

const full = { _tag: "StorageFull", store: "the record of connected assistants", limit: "volume" };

const answerOf = <A, E>(effect: Effect.Effect<A, E>) => Effect.map(Effect.result(effect), Result.match({ onFailure: (error): unknown => error, onSuccess: (value): unknown => value }));

const privateRoot = ({ root }: Disk) => {
  privateOnWindows(root);
  return root;
};

const holdsOpen = (directory: string) => system === "linux" && Bun.spawnSync(["ls", "-l", `/proc/${process.pid}/fd`]).stdout.includes(directory);

const planned = (directory: string) =>
  ({ osUser: osUserOf(system), scope: "personal", path: path.join(directory, "home", "config.toml"), alias, kind: "connect", program: "codex-cli", installation: "a".repeat(26), fingerprint: "none", target: "ownmcp", receipt: undefined }) as const;

const journal = (directory: string) => openJournal(journalIn(directory), osUserOf(system));

describe("the setup of assistants on a full disk", () => {
  test.each<readonly [string, "SQLITE_FULL" | "SQLITE_IOERR_SHMSIZE" | "SQLITE_CANTOPEN", (directory: string) => Effect.Effect<unknown, unknown>]>([
    ["on an empty folder", "SQLITE_FULL", () => Effect.void],
    ["with an installation and no journal", "SQLITE_FULL", installationIn],
    ["with a journal that holds a stopped connect", "SQLITE_IOERR_SHMSIZE", (directory) => Effect.scoped(Effect.flatMap(Effect.andThen(installationIn(directory), journal(directory)), (held) => held.claim(planned(directory))))],
    ["with a journal and no file entry left", "SQLITE_CANTOPEN", (directory) => Effect.scoped(Effect.andThen(installationIn(directory), journal(directory)))],
  ])("starts %s, answers StorageFull with nothing left open or staged, and opens one store for all calls once there is room", (_, code, prepared) =>
    onDisk("full-start", async (disk) => {
      const directory = privateRoot(disk);
      await Effect.runPromise(prepared(directory));
      const seen = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            yield* Effect.sync(() => disk.fill(code));
            const configurator = Context.get(yield* Layer.build(layerClientConfigurator(directory, installationIn(directory))), ClientConfigurator);
            const refused = yield* answerOf(configurator);
            const left = { open: holdsOpen(directory), staged: fs.readdirSync(directory).filter((name) => name.startsWith("installation.")) };
            yield* Effect.sync(disk.free);
            const together = yield* Effect.all([configurator, configurator], { concurrency: "unbounded" }).pipe(Effect.provideService(References.MaxOpsBeforeYield, 1));
            const opened = yield* configurator;
            return { refused, left, stores: new Set([...together, opened]).size, after: yield* answerOf(opened.reconcile) };
          }),
        ),
      );
      const claims = await Effect.runPromise(Effect.scoped(Effect.flatMap(journal(directory), ({ open }) => open)));
      expect({ ...seen, claims }).toEqual({ refused: full, left: { open: false, staged: [] }, stores: 1, after: undefined, claims: [] });
    }),
  );
});

const codex = definition("codex-cli");

const stateOf = (answer: unknown) => (typeof answer === "object" && answer !== null && "state" in answer ? answer.state : answer);

type Prepared = (where: Root, connect: Effect.Effect<unknown>) => Effect.Effect<unknown, unknown>;

const connected: Prepared = (_, connect) => connect;

const twice = (disk: Disk, operation: "connect" | "undo", at: Point | "before", prepared: Prepared, refusal?: "entries") => {
  const where = rootAt(privateRoot(disk), {});
  prepareDirectory(where, codex);
  const file = destinationIn(where, codex);
  const run = Effect.gen(function* () {
    let filling = false;
    const configurator = yield* configuratorIn(where, { reached: (point) => Effect.sync(() => void (filling && point === at && disk.fill(refusal))) });
    const connect = answerOf(configurator.connect({ client: codex, profile: "default" }));
    const asked = operation === "connect" ? connect : answerOf(configurator.undo({ client: codex }));
    yield* prepared(where, connect);
    yield* configurator.reconcile;
    filling = true;
    if (at === "before") yield* Effect.sync(() => disk.fill());
    const refused = yield* asked;
    const left = fs.readdirSync(path.dirname(file)).filter((name) => name.includes(".ownmcp-"));
    filling = false;
    yield* Effect.sync(disk.free);
    const after = stateOf(yield* asked);
    return { refused, left, after, again: stateOf(yield* asked), entry: fs.existsSync(file) };
  });
  return Effect.runPromise(Effect.scoped(run));
};

describe("a disk that gets full in the middle of", () => {
  test.each<readonly [Point | "before", string]>([
    ["before", "applied"],
    ["connect:intent", "applied"],
    ["connect:staged", "applied"],
    ["connect:recorded", "already_registered"],
    ["connect:observed", "already_registered"],
  ])("a connect, at %s, answers StorageFull and leaves no staged file, and the next connect works", (at, after) =>
    onDisk("full-connect", async (disk) => {
      expect(await twice(disk, "connect", at, () => Effect.void)).toEqual({ refused: full, left: [], after, again: "already_registered", entry: true });
    }),
  );

  test.each<Point | "before">(["before", "undo:intent", "undo:moved", "undo:removed", "undo:verified"])("an undo, at %s, answers StorageFull and leaves no copy, and the next undo works", (at) =>
    onDisk("full-undo", async (disk) => {
      expect(await twice(disk, "undo", at, connected)).toEqual({ refused: full, left: [], after: "removed", again: "removed", entry: false });
    }),
  );

  const removedByHand: Prepared = (where, connect) => Effect.andThen(connect, Effect.sync(() => fs.rmSync(destinationIn(where, codex))));

  const stopped: Prepared = (where) => Effect.scoped(Effect.flatMap(journal(where.data), (held) => held.claim({ ...planned(where.data), path: destinationIn(where, codex) })));

  const replacedByHand: Prepared = (where) =>
    Effect.scoped(
      Effect.gen(function* () {
        const configurator = yield* configuratorIn(where);
        yield* configurator.connect({ client: codex, profile: "work" });
        const file = destinationIn(where, codex);
        yield* Effect.sync(() => fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace('"work"', '"default"')));
      }),
    );

  test.each<readonly [string, Prepared, "connect" | "undo", string, string]>([
    ["a connect over an entry that the person replaced", replacedByHand, "connect", "already_registered", "already_registered"],
    ["a connect over an entry that the person removed", removedByHand, "connect", "applied", "already_registered"],
    ["an undo of an entry that the person removed", removedByHand, "undo", "already_absent", "already_absent"],
    ["a connect after a stopped one", stopped, "connect", "unresolved", "applied"],
  ])("%s, answers StorageFull, and the next call works", (_, prepared, operation, after, again) =>
    onDisk("full-again", async (disk) => {
      const seen = await twice(disk, operation, operation === "connect" ? "connect:intent" : "undo:intent", prepared);
      expect({ refused: seen.refused, left: seen.left, after: seen.after, again: seen.again }).toEqual({ refused: full, left: [], after, again });
    }),
  );

  test.skipIf(onVolume).each<readonly ["connect" | "undo", Point, Prepared, string, string]>([
    ["connect", "connect:recorded", () => Effect.void, "applied", "already_registered"],
    ["undo", "undo:intent", connected, "removed", "removed"],
  ])("the %s of an assistant whose folder takes no further name answers StorageFull for that folder and leaves no copy, and the next call works", (operation, at, prepared, after, again) =>
    onDisk("full-names", async (disk) => {
      const store = path.dirname(destinationIn(rootAt(disk.root, {}), codex));
      expect(await twice(disk, operation, at, prepared, "entries")).toEqual({ refused: { ...full, store }, left: [], after, again, entry: operation === "connect" });
    }),
  );

  test.skipIf(onVolume)("a connect of the Claude app answers StorageFull for the folder of its file and leaves no half file, and the next connect works", () =>
    onDisk("full-bundle", async (disk) => {
      const where = rootAt(privateRoot(disk), {});
      const store = path.dirname(bundleIn(where.data));
      const configured = Effect.scoped(
        Effect.gen(function* () {
          const configurator = yield* configuratorIn(where, { on: claudeOn, qualified: false });
          const connect = answerOf(configurator.connect({ client: definition("claude-desktop"), profile: "default" }));
          yield* Effect.sync(() => disk.fill("files"));
          const refused = yield* connect;
          yield* Effect.sync(disk.free);
          return { refused, left: fs.readdirSync(store), after: stateOf(yield* connect) };
        }),
      );
      expect(await Effect.runPromise(configured)).toEqual({ refused: { ...full, store }, left: [], after: "client_managed" });
    }));

  test("an undo for the Claude app answers StorageFull and names no other entry, and the next undo names the extension that is left", () =>
    onDisk("full-beside", async (disk) => {
      const where = rootAt(privateRoot(disk), {});
      const client = definition("claude-desktop");
      prepareDirectory(where, client, claudeOn);
      installExtension(where, JSON.stringify({ server: { mcp_config: launchOf(where.command, "work", installationOf(where)) } }));
      const configured = Effect.scoped(
        Effect.gen(function* () {
          const configurator = yield* configuratorIn(where, { on: claudeOn });
          const before = stateOf(yield* answerOf(configurator.connect({ client, profile: "default" })));
          yield* Effect.sync(() => disk.fill());
          const refused = yield* answerOf(configurator.undo({ client }));
          yield* Effect.sync(disk.free);
          return { before, refused, after: yield* answerOf(configurator.undo({ client })) };
        }),
      );
      expect(await Effect.runPromise(configured)).toEqual({ before: "applied", refused: full, after: expect.objectContaining({ state: "client_managed", reason: "extension" }) });
    }));

  test.each(["files", "entries"] as const)("the folder of an assistant, with no room for %s, names that folder, and the next connect works", (refusal) =>
    onDisk("full-folder", async (disk) => {
      const home = path.join(disk.root, "codex");
      const root = scratch("full-folder-data");
      privateOnWindows(root);
      const where = rootAt(root, { CODEX_HOME: home });
      const configured = Effect.scoped(
        Effect.gen(function* () {
          const configurator = yield* configuratorIn(where);
          const connect = answerOf(configurator.connect({ client: codex, profile: "default" }));
          yield* Effect.sync(() => disk.fill(refusal));
          const refused = yield* connect;
          yield* Effect.sync(disk.free);
          return { refused, left: fs.readdirSync(home), after: stateOf(yield* connect) };
        }),
      );
      expect(await Effect.runPromise(configured)).toEqual({ refused: { ...full, store: home }, left: [], after: "applied" });
    }));
});
