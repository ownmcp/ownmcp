import path from "node:path";
import { DataClass, DataDeletion } from "@ownmcp.dev/contracts/account-data";
import { CaptureDeletion } from "@ownmcp.dev/contracts/capture";
import { Schema } from "effect";
import { type Environment, row, run, startDaemon, until, verdict } from "./harness.ts";
import { shown, type Target } from "./installed-targets.ts";

export type KeyLock = { readonly lock: () => Promise<void>; readonly unlock: () => Promise<void> };

const startChild = path.join(import.meta.dir, "mirror-start-child.ts");

const Stored = Schema.Record(Schema.String, Schema.Struct({ key: Schema.String, store: Schema.Boolean, marker: Schema.optionalKey(Schema.String) }));

const Recorded = Schema.Struct({ site: Schema.String, entries: Schema.Record(Schema.String, Schema.Array(Schema.Number)), folders: Schema.Array(Schema.String), refs: Schema.Array(Schema.Struct({ purpose: Schema.String, account: Schema.String, generation: Schema.String })), former: Schema.Array(Schema.String) });

const accounts = { plain: "deletion0001", kept: "deletion0002", locked: "deletion0003", stopped: "deletion0004", cut: "deletion0005" } as const;

const Listed = Schema.Struct({ accounts: Schema.Array(Schema.Struct({ selector: Schema.String, state: Schema.String })) });

const whole = (account: string) => ({ key: "Found", store: true, marker: `start marker ${account} zebra` });

const gone = { key: "Missing", store: false };

const keyLeft = { key: "Found", store: false };

const same = (seen: object, expected: object) => verdict(Bun.deepEquals(seen, expected), `seen ${JSON.stringify(seen)}, expected ${JSON.stringify(expected)}`);

export const deletionRows = async ({ target, env, data, work, keyLock }: { readonly target: Pick<Target, "engine" | "command" | "addon">; readonly env: Environment; readonly data: string; readonly work: string; readonly keyLock?: KeyLock }) => {
  const childEnv = { ...env, OWNMCP_START_CREDENTIALS: "system", OWNMCP_TEST_ADDON: target.addon };
  const child = async (...words: ReadonlyArray<string>) => {
    const ran = await run([process.execPath, startChild, data, ...words], { env: childEnv, cwd: work, timeoutMs: 120_000 });
    if (ran.exitCode !== 0) throw new Error(`${words.join(" ")}: ${shown(ran)}`);
    return ran.stdout.trim().split(/\r?\n/u).at(-1) ?? "";
  };
  const stored = async (...accounts: ReadonlyArray<string>) => Schema.decodeUnknownSync(Stored)(JSON.parse(await child("stored", accounts.join(","))));
  const asked = async (action: string, input: object): Promise<unknown> => {
    const ran = await run([target.command, ...action.split(" "), "--input", "-", "--json"], { env, cwd: work, stdin: JSON.stringify(input), timeoutMs: 60_000 });
    if (ran.exitCode !== 0) throw new Error(`${action}: ${shown(ran)}, answer ${ran.stdout.trim().slice(-600)}`);
    return JSON.parse(ran.stdout);
  };
  const stateOf = async (account: string) => Schema.decodeUnknownSync(Listed)(await asked("account list", {})).accounts.find(({ selector }) => selector === account)?.state ?? "not listed";
  const deleted = async (account: string, classes: ReadonlyArray<DataClass> = ["mirror", "browser"]) => {
    const { state, classes: results } = Schema.decodeUnknownSync(DataDeletion)(await asked("account delete-data", { account, classes }));
    return { state, classes: Object.fromEntries(results.map((held) => [held.name, held.result === "held" ? held.cause : held.result])) };
  };
  const ended = (account: string) => until(async () => (await stateOf(account)) === "not listed", 60_000, `The end of the deletion of ${account}`);
  const heldByLock = { state: "deleting", classes: { mirror: "locked", browser: "erased" } };

  const { plain, kept, locked, stopped, cut } = accounts;
  const all = Object.values(accounts).join(",");
  await child("enrol", all);
  await child("seed", all);
  let engine = await startDaemon(target.engine, env);

  await row("the installed engine deletes the data of a disconnected account and its key in the key service of the system, and the data and the key of another account stay", async () => {
    await asked("account disconnect", { account: plain });
    const deletion = await deleted(plain);
    return same({ deletion, listed: await stateOf(plain), stored: await stored(plain, kept) }, { deletion: { state: "erased", classes: { mirror: "erased", browser: "erased" } }, listed: "not listed", stored: { [plain]: gone, [kept]: whole(kept) } });
  });

  if (keyLock !== undefined) {
    await row("a deletion while the key service is locked says that it waits, another account still pauses and resumes, and the deletion ends once the service is open", async () => {
      await asked("account disconnect", { account: locked });
      await keyLock.lock();
      const waiting = { deletion: await deleted(locked), listed: await stateOf(locked), other: [await asked("account pause", { account: kept }), await asked("account resume", { account: kept })] };
      await keyLock.unlock();
      await ended(locked);
      return same(
        { ...waiting, stored: await stored(kept, locked) },
        { deletion: heldByLock, listed: "deleting", other: [{ account: kept, state: "paused" }, { account: kept, state: "active" }], stored: { [kept]: whole(kept), [locked]: gone } },
      );
    });

    await row("a deletion that waits for the locked key service also ends after the engine was stopped before the unlock and started again after it", async () => {
      await asked("account disconnect", { account: stopped });
      await keyLock.lock();
      const deletion = await deleted(stopped);
      await engine.stop();
      await keyLock.unlock();
      const between = await stored(stopped);
      engine = await startDaemon(target.engine, env);
      const listed = await stateOf(kept);
      await ended(stopped);
      return same({ deletion, between, listed, stored: await stored(kept, stopped) }, { deletion: heldByLock, between: { [stopped]: keyLeft }, listed: "active", stored: { [kept]: whole(kept), [stopped]: gone } });
    });
  }

  let site = "";

  await row("a deletion of all data that is cut at its first key is over once the installed engine runs again, and the recordings of another account and of the site of both stay readable", async () => {
    const both = [cut, kept].join(",");
    const recorded = async (former = "none") => Schema.decodeUnknownSync(Recorded)(JSON.parse(await child("recorded", both, former)));
    await asked("account disconnect", { account: cut });
    await engine.stop();
    await child("record", both);
    const before = await recorded();
    site = before.site;
    const killed = await run([process.execPath, startChild, data, "cut", cut, "mirror"], { env: childEnv, cwd: work, timeoutMs: 120_000 });
    engine = await startDaemon(target.engine, env);
    await ended(cut);
    const emptied = await asked("capture delete", { account: cut });
    await engine.stop();
    const after = await recorded(JSON.stringify(before.refs.filter(({ account }) => account === `account/${cut}`)));
    const mirrors = await stored(cut, kept);
    engine = await startDaemon(target.engine, env);
    return same(
      { before: before.entries, killed: killed.stdout.trim().split(/\r?\n/u).at(-1), emptied: Schema.decodeUnknownSync(CaptureDeletion)(emptied).deletion, after: { entries: after.entries, folders: after.folders, refs: after.refs.length, former: after.former }, mirrors },
      { before: { [cut]: [1], [kept]: [1], site: [1] }, killed: "killed-after-mirror", emptied: { result: "erased" }, after: { entries: { [cut]: [], [kept]: [1], site: [1] }, folders: [kept], refs: 2, former: ["Missing"] }, mirrors: { [cut]: gone, [kept]: whole(kept) } },
    );
  });

  await row("the installed engine deletes the recordings of a site and leaves those of an account", async () => {
    const emptied = Schema.decodeUnknownSync(CaptureDeletion)(await asked("capture delete", { site }));
    return same({ deletion: emptied.deletion, owners: emptied.owners.map((owner) => ("account" in owner ? owner.account : owner.site)) }, { deletion: { result: "erased" }, owners: [kept] });
  });

  await engine.stop();
  await child("clean", all);
};
