import { describe, expect, onTestFinished, test } from "bun:test";
import { existsSync, rmSync } from "node:fs";
import { accountLayout } from "@ownmcp.dev/browser/profile";
import { RecipeVersion } from "@ownmcp.dev/format/registry";
import { keyFor, ready, unavailable } from "@ownmcp.dev/mirror/credential";
import { mirrorClass } from "@ownmcp.dev/mirror/erase";
import { mirrorMigrations } from "@ownmcp.dev/mirror/mirror";
import { open } from "@ownmcp.dev/mirror/store";
import { Duration, Effect } from "effect";
import type { SqlClient } from "effect/sql";
import { childProgram, savedAt } from "../../test/bridge/saved.ts";
import { scratch } from "../../test/harness.ts";
import { fileCredentials, keyFile, markerIn, servicesAt } from "../../test/mirror-start.ts";
import { integration } from "../../test/platform-engine.ts";
import { connect, type Engine, engineAt, markerBody, type Seams } from "../../test/saved-accounts.ts";
import { browserClass, captureClass } from "../account-erasers.ts";
import { mirrorLayout } from "../mirror-layout.ts";
import { bridgeStops } from "./stops.ts";

const generation = "g1";

const inFile = <A>(root: string, account: string, use: (sql: SqlClient.SqlClient) => Effect.Effect<A, unknown>) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const key = yield* keyFor({ purpose: "mirror", account, generation }, "retained");
        return yield* use(yield* open({ path: mirrorLayout(root).fileOf(account, generation), key, identity: account, generation: "retained", migrations: mirrorMigrations }));
      }),
    ).pipe(Effect.provide(servicesAt(root))),
  );

const signedIn = (root: string, account: string) => inFile(root, account, (sql) => sql`INSERT INTO bridge_session (kind, name, value) VALUES ('format', '', 2), ('site', '', ''), ('key', 'token', x'01')`);

const rowsIn = (root: string, account: string) => inFile(root, account, (sql) => Effect.map(sql<{ readonly kind: string }>`SELECT kind FROM bridge_session`, (rows) => rows.length));

const messageIn = (root: string, account: string) => Effect.runPromise(markerIn(root, account, generation).pipe(Effect.provide(servicesAt(root))));

const bridges = bridgeStops([{ id: integration, version: RecipeVersion.make("1.0.0") }]);

const disconnected = async (label: string, seams: Seams = {}) => {
  const root = scratch(label);
  const engine = await engineAt(root, { bridges, retry: Duration.millis(20), ...seams });
  onTestFinished(engine.close);
  const account = await connect(root, engine, "alice");
  await engine.disconnect(account);
  await signedIn(root, account);
  return { root, engine, account };
};

const stateIn = async (engine: Engine, account: string) => (await engine.known()).find((row) => row.account === account)?.held?._tag;

const until = async (over: () => Promise<boolean>) => {
  for (const deadline = Date.now() + 10_000; Date.now() < deadline && !(await over()); ) await Bun.sleep(20);
  return over();
};

describe("the deletion of the sign-in of an account of a bridge", () => {
  test("alone leaves its messages, which the class of the messages then takes with their file", async () => {
    const { root, engine, account } = await disconnected("session-erase");
    const first = await engine.erase(account, [browserClass]);
    const between = { rows: await rowsIn(root, account), message: await messageIn(root, account) };
    const second = await engine.erase(account, [mirrorClass]);
    expect({ first, between, second, file: existsSync(mirrorLayout(root).fileOf(account, generation)) }).toEqual({
      first: { _tag: "Done", state: "disconnected", classes: [{ name: "browser", result: "erased" }, { name: "mirror", result: "retained" }] },
      between: { rows: 0, message: markerBody(account) },
      second: { _tag: "Done", state: "erased", classes: [{ name: "mirror", result: "erased" }] },
      file: false,
    });
  }, 30_000);

  test("is named as open while its session is left, also without a browser folder", async () => {
    const { root, engine, account } = await disconnected("session-left");
    rmSync(accountLayout(root, account).root, { recursive: true });
    const answer = await engine.erase(account, [captureClass]);
    expect({ answer, rows: await rowsIn(root, account) }).toEqual({
      answer: { _tag: "Done", state: "disconnected", classes: [{ name: "capture", result: "erased" }, { name: "mirror", result: "retained" }, { name: "browser", result: "retained" }] },
      rows: 3,
    });
  }, 30_000);

  test("after the messages, their file and their key are gone is erased", async () => {
    const { engine, account } = await disconnected("session-after-mirror");
    const first = await engine.erase(account, [mirrorClass]);
    const second = await engine.erase(account, [browserClass]);
    expect({ first, second }).toEqual({
      first: { _tag: "Done", state: "disconnected", classes: [{ name: "mirror", result: "erased" }, { name: "browser", result: "retained" }] },
      second: { _tag: "Done", state: "erased", classes: [{ name: "browser", result: "erased" }] },
    });
  }, 30_000);

  test("in a file whose key is gone is erased", async () => {
    const { root, engine, account } = await disconnected("session-no-key");
    rmSync(keyFile(root, { purpose: "mirror", account, generation }));
    const answer = await engine.erase(account, [browserClass]);
    expect({ answer, file: existsSync(mirrorLayout(root).fileOf(account, generation)) }).toEqual({
      answer: { _tag: "Done", state: "disconnected", classes: [{ name: "browser", result: "erased" }, { name: "mirror", result: "retained" }] },
      file: true,
    });
  }, 30_000);

  test("is held as locked behind a locked key store, and done once it is unlocked", async () => {
    let isLocked = false;
    const root = scratch("session-locked");
    const credentials = fileCredentials(root);
    const locked = unavailable("ItemLocked");
    const engine = await engineAt(root, {
      bridges,
      retry: Duration.millis(20),
      fixture: { credentials: { ...credentials, lookup: (ref) => Effect.suspend(() => (isLocked ? Effect.succeed(locked) : credentials.lookup(ref))), keyring: Effect.sync(() => (isLocked ? locked : ready)) } },
    });
    onTestFinished(engine.close);
    const account = await connect(root, engine, "alice");
    await engine.disconnect(account);
    await signedIn(root, account);
    isLocked = true;
    const answer = await engine.erase(account, [browserClass]);
    const during = await rowsIn(root, account);
    isLocked = false;
    const isGone = await until(async () => (await rowsIn(root, account)) === 0);
    expect({ answer, during, isGone, state: await stateIn(engine, account), message: await messageIn(root, account) }).toEqual({
      answer: { _tag: "Done", state: "disconnected", classes: [{ name: "browser", result: "held", cause: "locked" }, { name: "mirror", result: "retained" }] },
      during: 3,
      isGone: true,
      state: "Disconnected",
      message: markerBody(account),
    });
  }, 30_000);

  test("that a kill cut short is done at the next start", async () => {
    const root = scratch("session-erase-kill");
    const first = await savedAt(root);
    await first.plant("a", { format: 2, keys: { token: "old" } });
    await first.say("a");
    await first.close();
    const child = Bun.spawn([process.execPath, "--no-install", childProgram, root, "erase", "before"], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const [output, errors] = await Promise.all([child.stdout.text(), child.stderr.text(), child.exited]);
    const between = await rowsIn(root, "a");
    const next = await savedAt(root);
    onTestFinished(next.close);
    const { finish } = await next.deletions();
    await next.run(finish("a"));
    expect({ output, errors, between, rows: await rowsIn(root, "a"), message: await messageIn(root, "a") }).toEqual({ output: "", errors: "", between: 3, rows: 0, message: markerBody("a") });
  }, 60_000);
});
