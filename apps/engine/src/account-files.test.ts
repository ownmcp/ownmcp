import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, renameSync, rmSync, symlinkSync } from "node:fs";
import path from "node:path";
import { Duration, Effect } from "effect";
import { closeWorlds, contentIn, folderIn, placeIn, saveIn, type World, worldAt, type WorldOptions } from "../test/account-files.ts";
import { privateOnWindows } from "../test/configurator-fixture.ts";
import { scratch } from "../test/harness.ts";
import { actionOver, callAction } from "../test/platform-engine.ts";
import { answerOf, closeAll, joinedIn, startedAt, until } from "../test/registered-accounts.ts";
import { connect, engineAt, filledStoresIn } from "../test/saved-accounts.ts";
import { mirrorLayout } from "./mirror-layout.ts";

afterEach(async () => {
  await closeWorlds();
  await closeAll();
});

const every = ["browser", "mirror", "capture"] as const;

const retry = Duration.millis(20);

const hasModes = process.platform !== "win32" && process.getuid?.() !== 0;

const own = { "photo.png": "a picture", "letter.pdf": "a letter" };

const persons = { "notes.txt": "written by the person", "trip/plan.txt": "below a folder" };

const erasedClasses = (...names: ReadonlyArray<string>) => names.map((name) => ({ name, result: "erased" }));

const deletedIn = (emptied: string) => [...erasedClasses(...every), { name: "file", result: "erased", emptied }];

const keptIn = (folder: string) => [...erasedClasses(...every), { name: "file", result: "erased", folder }];

const refusedAt = (at: string) => ["InputInvalid", [at]];

const accountsAt = async (label: string, files: { readonly saved?: { readonly [name: string]: string }; readonly placed?: { readonly [name: string]: string } } = {}) => {
  const root = scratch(label);
  const [account = "", other = ""] = await joinedIn(root, 2);
  for (const held of [account, other]) {
    if (files.saved !== undefined) await saveIn(root, held, files.saved);
    if (files.placed !== undefined) placeIn(root, held, files.placed);
  }
  return { root, account, other, folder: folderIn(root, account), away: `${folderIn(root, account)}-away` };
};

const disconnectedAt = async (root: string, account: string, options?: WorldOptions) => {
  const world = await worldAt(root, options);
  await world.call("account disconnect", { account });
  return world;
};

const holdMirror = (root: string, account: string) => {
  const stuck = `${mirrorLayout(root).fileOf(account, "g1")}-journal`;
  mkdirSync(path.join(stuck, "inner"), { recursive: true });
  return () => rmSync(stuck, { recursive: true });
};

const isGone = (world: World, account: string) => until(async () => (await world.stateOf(account)) === "Erased");

const commitLost = (root: string) => {
  const cut = { armed: false };
  const commit = (file: string) => {
    if (!cut.armed || file !== mirrorLayout(root).fence) return undefined;
    cut.armed = false;
    return "after" as const;
  };
  return { cut, fixture: { commit } };
};

describe("the files of an account that is deleted", () => {
  test("go with the whole folder after delete, also those of the person and those below a folder, and the files of the other account stay", async () => {
    const { root, account, other, folder } = await accountsAt("files-delete", { saved: own, placed: persons });
    const world = await disconnectedAt(root, account);
    const answer = await world.call("account delete", { account, files: "delete" });
    expect({ answer, folder: existsSync(folder), other: contentIn(folderIn(root, other)), records: [...new Set(await world.records())], state: await world.stateOf(account) }).toEqual({
      answer: { account, state: "erased", classes: deletedIn(folder), files: null, kept: false },
      folder: false,
      other: { ...own, ...persons },
      records: [other],
      state: "Erased",
    });
  });

  test("stay with equal bytes after keep, without a record, and the account is erased", async () => {
    const { root, account, other, folder } = await accountsAt("files-keep", { saved: own, placed: persons });
    const world = await disconnectedAt(root, account);
    const answer = await world.call("account delete", { account, files: "keep" });
    expect({ answer, files: contentIn(folder), records: [...new Set(await world.records())], state: await world.stateOf(account) }).toEqual({
      answer: { account, state: "erased", classes: keptIn(folder), files: null, kept: true },
      files: { ...own, ...persons },
      records: [other],
      state: "Erased",
    });
  });

  test("need the choice: without it the call is refused at /files and changes nothing", async () => {
    const { root, account, folder } = await accountsAt("files-unchosen", { saved: own });
    const { target, stateOf } = await startedAt(root, () => Effect.die(new Error("No account of this test calls its site.")));
    await callAction(target, "account disconnect", { account });
    const answer = await answerOf(actionOver(target, "account delete", { account }));
    expect({ answer, files: contentIn(folder), stores: filledStoresIn(root).includes(account), state: await stateOf(account) }).toEqual({ answer: refusedAt("/files"), files: own, stores: true, state: "disconnected" });
  });
});

describe("the folder that the answer names as emptied", () => {
  test.each([
    ["is missing", undefined],
    ["is empty", {}],
  ])("is left out when it %s", async (_, placed) => {
    const { root, account } = await accountsAt("files-nothing", placed === undefined ? {} : { placed });
    const world = await disconnectedAt(root, account);
    expect(await world.call("account delete", { account, files: "delete" })).toEqual({ account, state: "erased", classes: erasedClasses(...every, "file"), files: null, kept: false });
  });

  test("is named by account delete-data when that call ends a deletion that waited for the folder", async () => {
    const { root, account, folder, away } = await accountsAt("files-ended", { saved: own });
    const world = await disconnectedAt(root, account);
    renameSync(folder, away);
    const waits = Object(await world.call("account delete", { account, files: "delete" })).state;
    renameSync(away, folder);
    const ends = await world.call("account delete-data", { account, classes: every });
    expect({ waits, ends, left: contentIn(folder) }).toEqual({ waits: "deleting", ends: { account, state: "erased", classes: deletedIn(folder) }, left: {} });
  });
});

describe("a file that nobody decided about", () => {
  test("stays when the person puts it into the folder between the look and the last step of account delete-data", async () => {
    const { root, account, folder } = await accountsAt("files-between");
    let puts = false;
    const world = await disconnectedAt(root, account, {
      fixture: {
        executed: (file, statement) => {
          if (!puts || file !== mirrorLayout(root).fence || !statement.includes("INSERT INTO erasure")) return;
          puts = false;
          placeIn(root, account, persons);
        },
      },
    });
    puts = true;
    const answer = await world.call("account delete-data", { account, classes: every });
    expect({ puts, answer, files: contentIn(folder) }).toEqual({ puts: false, answer: { account, state: "erased", classes: erasedClasses(...every) }, files: persons });
  });

  test("stays after account delete-data with every class, which retains the class with the folder and the number of saved files, and after a restart", async () => {
    const { root, account, folder } = await accountsAt("files-delete-data", { saved: own, placed: persons });
    const world = await disconnectedAt(root, account, { retry });
    const answer = await world.call("account delete-data", { account, classes: every });
    await Bun.sleep(200);
    await world.close();
    const next = await worldAt(root, { retry });
    await Bun.sleep(200);
    expect({ answer, files: contentIn(folder), state: await next.stateOf(account), shown: await next.call("account files", { account }) }).toEqual({
      answer: { account, state: "disconnected", classes: [...erasedClasses(...every), { name: "file", result: "retained", folder, files: 2, others: "some" }] },
      files: { ...own, ...persons },
      state: "Disconnected",
      shown: { account, folder, files: 2, bytes: 17, others: "some", choice: null, deletion: null },
    });
  });

  test("keeps the account when only the person put a file there, and an intent of an earlier version leaves it too", async () => {
    const { root, account, folder } = await accountsAt("files-person", { placed: persons });
    const release = holdMirror(root, account);
    const world = await disconnectedAt(root, account);
    const first = await world.call("account delete-data", { account, classes: every });
    const pending = await world.pending();
    await world.close();
    release();
    const next = await worldAt(root, { retry });
    const over = await until(async () => (await next.pending()).length === 0);
    expect({ first, pending, over, files: contentIn(folder), state: await next.stateOf(account) }).toEqual({
      first: { account, state: "disconnected", classes: [{ name: "browser", result: "erased" }, { name: "mirror", result: "held", cause: "fileError" }, { name: "capture", result: "erased" }, { name: "file", result: "retained", folder, files: 0, others: "some" }] },
      pending: [...every],
      over: true,
      files: persons,
      state: "Disconnected",
    });
  });

  test("keeps the account while the disk of the folder is away, since nobody can say that it has none", async () => {
    const { root, account } = await accountsAt("files-unknown");
    const { media } = mirrorLayout(root);
    symlinkSync(path.join(root, "absent-disk"), media, "junction");
    const world = await disconnectedAt(root, account);
    expect(await world.call("account delete-data", { account, classes: every })).toEqual({ account, state: "disconnected", classes: [...erasedClasses(...every), { name: "file", result: "retained", folder: folderIn(root, account), files: 0, others: "unknown" }] });
  });
});

describe("an account without a file and without a folder", () => {
  test.each([
    ["account delete-data", (world: World, account: string) => world.call("account delete-data", { account, classes: every }), {}],
    ["account delete with delete", (world: World, account: string) => world.call("account delete", { account, files: "delete" }), { files: null, kept: false }],
    ["account delete with keep", (world: World, account: string) => world.call("account delete", { account, files: "keep" }), { files: null, kept: false }],
  ] as const)("is erased by %s", async (_, deleted, more) => {
    const { root, account } = await accountsAt("files-none");
    const world = await disconnectedAt(root, account);
    const answer = await deleted(world, account);
    expect({ answer, state: await world.stateOf(account) }).toMatchObject({ answer: { account, state: "erased", ...more }, state: "Erased" });
  });

  test("can be deleted again with delete while another class is held", async () => {
    const { root, account } = await accountsAt("files-none-again");
    const release = holdMirror(root, account);
    const world = await disconnectedAt(root, account);
    const states = [];
    states.push(Object(await world.call("account delete", { account, files: "delete" })).state);
    states.push(Object(await world.call("account delete", { account, files: "delete" })).state);
    release();
    states.push(Object(await world.call("account delete", { account, files: "delete" })).state);
    expect(states).toEqual(["deleting", "deleting", "erased"]);
  });
});

describe("the stored choice", () => {
  test.each([
    ["delete", { files: {}, kept: false }],
    ["keep", { files: { ...own, ...persons }, kept: true }],
  ] as const)("%s holds over a stop between its write and the first removal", async (files, expected) => {
    const { root, account, folder } = await accountsAt(`files-stop-${files}`, { saved: own, placed: persons });
    const { cut, fixture } = commitLost(root);
    const world = await disconnectedAt(root, account, { fixture });
    cut.armed = true;
    await world.call("account delete", { account, files });
    await world.close();
    const between = { files: contentIn(folder), stores: filledStoresIn(root).includes(account) };
    const next = await worldAt(root, { retry });
    const gone = await isGone(next, account);
    const { kept } = Object(await next.call("account delete", { account, files }));
    expect({ cut: cut.armed, between, gone, files: contentIn(folder), kept }).toEqual({ cut: false, between: { files: { ...own, ...persons }, stores: true }, gone: true, ...expected });
  });

  test.each([
    ["delete", {}],
    ["keep", { ...own, ...persons }],
  ] as const)("%s holds over a stop after the first class is gone", async (files, left) => {
    const { root, account, folder } = await accountsAt(`files-later-${files}`, { saved: own, placed: persons });
    const world = await disconnectedAt(root, account, { before: () => Effect.die(new Error("The process is gone.")) });
    await world.call("account delete", { account, files }).catch(() => undefined);
    await world.close();
    const between = { files: contentIn(folder), stores: filledStoresIn(root).includes(account) };
    const next = await worldAt(root, { retry });
    expect({ between, gone: await isGone(next, account), files: contentIn(folder) }).toEqual({ between: { files: { ...own, ...persons }, stores: false }, gone: true, files: left });
  });

  test("keep is not taken back by a later delete, before and after a restart, for an account with files of the person alone", async () => {
    const { root, account, folder } = await accountsAt("files-keep-delete", { placed: persons });
    const release = holdMirror(root, account);
    const world = await disconnectedAt(root, account);
    const kept = await world.call("account delete", { account, files: "keep" });
    const before = await world.call("account delete", { account, files: "delete" });
    await world.close();
    const next = await worldAt(root, { retry });
    const shown = await next.call("account files", { account });
    const after = await next.call("account delete", { account, files: "delete" });
    release();
    const gone = await isGone(next, account);
    expect({ kept, before, shown, after, gone, files: contentIn(folder) }).toEqual({
      kept: { account, state: "deleting", classes: [{ name: "browser", result: "erased" }, { name: "mirror", result: "held", cause: "fileError" }, { name: "capture", result: "erased" }, { name: "file", result: "erased", folder }], files: null, kept: false },
      before: refusedAt("/files"),
      shown: { account, folder, files: 0, bytes: 0, others: "some", choice: "keep", deletion: null },
      after: refusedAt("/files"),
      gone: true,
      files: persons,
    });
  });

  test("keep is not taken back while the folder is empty, and a file that the person adds later stays", async () => {
    const { root, account, folder } = await accountsAt("files-keep-empty");
    const release = holdMirror(root, account);
    const world = await disconnectedAt(root, account, { retry });
    await world.call("account delete", { account, files: "keep" });
    const later = await world.call("account delete", { account, files: "delete" });
    placeIn(root, account, persons);
    release();
    const gone = await isGone(world, account);
    expect({ later, gone, files: contentIn(folder) }).toEqual({ later: refusedAt("/files"), gone: true, files: persons });
  });

  test("delete waits while the folder is away, names it in the answer and after a restart, and ends once the folder is back, with no file left", async () => {
    const { root, account, folder, away } = await accountsAt("files-away", { saved: own, placed: persons });
    const world = await disconnectedAt(root, account);
    renameSync(folder, away);
    const answer = await world.call("account delete", { account, files: "delete" });
    await world.close();
    const next = await worldAt(root, { retry });
    const shown = await next.call("account files", { account });
    const during = contentIn(away);
    renameSync(away, folder);
    const gone = await isGone(next, account);
    const deletion = { held: "folder", folder, files: 2, bytes: 17 };
    expect({ answer, shown, during, gone, left: existsSync(folder) }).toEqual({
      answer: { account, state: "deleting", classes: [...erasedClasses(...every), { name: "file", result: "held", cause: "fileError" }], files: deletion, kept: false },
      shown: { account, folder, files: 2, bytes: 17, others: "unknown", choice: "delete", deletion },
      during: { ...own, ...persons },
      gone: true,
      left: false,
    });
  });

  test("delete changes to keep while the folder is away: the deletion ends at once, and the folder keeps every file when it is back", async () => {
    const { root, account, folder, away } = await accountsAt("files-away-keep", { saved: own, placed: persons });
    const world = await disconnectedAt(root, account, { retry });
    renameSync(folder, away);
    const waits = Object(await world.call("account delete", { account, files: "delete" })).state;
    const ends = await world.call("account delete", { account, files: "keep" });
    renameSync(away, folder);
    await Bun.sleep(200);
    await world.close();
    const next = await worldAt(root, { retry });
    await Bun.sleep(200);
    expect({ waits, ends, pending: await next.pending(), files: contentIn(folder), again: await next.call("account delete", { account, files: "delete" }), after: contentIn(folder) }).toEqual({
      waits: "deleting",
      ends: { account, state: "erased", classes: erasedClasses(...every, "file"), files: null, kept: false },
      pending: [],
      files: { ...own, ...persons },
      again: { account, state: "erased", classes: [], files: null, kept: true },
      after: { ...own, ...persons },
    });
  });

  test("a folder that the person deleted by hand holds the delete over a restart, the answer names it, and keep ends the deletion for good", async () => {
    const { root, account, folder } = await accountsAt("files-gone-keep", { saved: own, placed: persons });
    const world = await disconnectedAt(root, account, { retry });
    rmSync(folder, { recursive: true });
    const { state, files } = Object(await world.call("account delete", { account, files: "delete" }));
    await world.close();
    const next = await worldAt(root, { retry });
    await Bun.sleep(200);
    const shown = await next.call("account files", { account });
    const ends = await next.call("account delete", { account, files: "keep" });
    await next.close();
    const last = await worldAt(root, { retry });
    const deletion = { held: "folder", folder, files: 2, bytes: 17 };
    expect({ state, files, shown, ends, pending: await last.pending(), after: await last.stateOf(account), left: existsSync(folder) }).toEqual({
      state: "deleting",
      files: deletion,
      shown: { account, folder, files: 2, bytes: 17, others: "unknown", choice: "delete", deletion },
      ends: { account, state: "erased", classes: erasedClasses(...every, "file"), files: null, kept: false },
      pending: [],
      after: "Erased",
      left: false,
    });
  });

  test.each([
    ["recorded files", { saved: own }],
    ["files of the person alone", { placed: persons }],
  ] as const)("delete is still the choice after the person removed the empty folder and called it again, and the deletion ends by itself: %s", async (_, files) => {
    const { root, account, folder } = await accountsAt("files-emptied", files);
    const release = holdMirror(root, account);
    const world = await disconnectedAt(root, account, { retry });
    await world.call("account delete", { account, files: "delete" });
    rmSync(folder, { recursive: true });
    const again = Object(await world.call("account delete", { account, files: "delete" }));
    const { choice } = Object(await world.call("account files", { account }));
    release();
    expect({ again: again.state, choice, ends: await isGone(world, account) }).toEqual({ again: "deleting", choice: "delete", ends: true });
  });

  test("delete ends by itself after a restart that made the missing folder for all files again", async () => {
    const { root, account } = await accountsAt("files-remade");
    const world = await disconnectedAt(root, account, { retry });
    rmSync(mirrorLayout(root).media, { recursive: true, force: true });
    const { state, files } = Object(await world.call("account delete", { account, files: "delete" }));
    await world.close();
    const next = await worldAt(root, { retry });
    expect({ state, held: files?.held, ends: await isGone(next, account) }).toEqual({ state: "deleting", held: "folder", ends: true });
  });

  test("delete takes the files that the system writes", async () => {
    const { root, account, folder } = await accountsAt("files-system", { placed: { ".DS_Store": "names", "Thumbs.db": "pictures" } });
    const world = await disconnectedAt(root, account);
    const { state } = Object(await world.call("account delete", { account, files: "delete" }));
    expect({ state, left: contentIn(folder) }).toEqual({ state: "erased", left: {} });
  });

  test("a file of the person beside the parts is named", async () => {
    const { root, account } = await accountsAt("files-in-parts", { placed: { ".parts/mine.txt": "mine" } });
    const world = await disconnectedAt(root, account);
    expect(await world.call("account files", { account })).toMatchObject({ files: 0, others: "some" });
  });

  test("an open delete stays a delete when account delete-data comes in between", async () => {
    const { root, account, folder, away } = await accountsAt("files-mixed", { saved: own });
    const world = await disconnectedAt(root, account, { retry });
    renameSync(folder, away);
    await world.call("account delete", { account, files: "delete" });
    await world.call("account delete-data", { account, classes: every });
    const { choice } = Object(await world.call("account files", { account }));
    renameSync(away, folder);
    expect({ choice, gone: await isGone(world, account), left: existsSync(folder) }).toEqual({ choice: "delete", gone: true, left: false });
  });
});

describe("the answer of account delete", () => {
  test.each([
    ["a file of the person alone", persons, true],
    ["an empty folder", {}, false],
    ["the files that Finder and File Explorer write", { ".DS_Store": "finder", "Thumbs.db": "explorer", "desktop.ini": "explorer" }, false],
  ] as const)("says with keep and %s whether a file is there, and the call sent again says the same, before and after a restart", async (_, placed, kept) => {
    const { root, account, folder } = await accountsAt("files-kept", { placed });
    const world = await disconnectedAt(root, account);
    const delete_ = (at: World, files: "delete" | "keep") => at.call("account delete", { account, files });
    const first = Object(await delete_(world, "keep")).kept;
    const again = await delete_(world, "keep");
    await world.close();
    const next = await worldAt(root);
    const answer = { account, state: "erased", classes: [], files: null, kept };
    expect({ first, again, after: [await delete_(next, "keep"), await delete_(next, "delete")], files: contentIn(folder), folder: existsSync(folder) }).toEqual({ first: kept, again: answer, after: [answer, answer], files: placed, folder: Object.keys(placed).length > 0 });
  });

  test.skipIf(!hasModes)("names the first file that cannot go, and the next try ends the deletion once it can", async () => {
    const name = path.join("trip", "letter.pdf");
    const { root, account, folder } = await accountsAt("files-stuck", { saved: { "photo.png": "a picture", [name]: "a letter" } });
    const world = await disconnectedAt(root, account, { retry });
    chmodSync(path.join(folder, "trip"), 0o500);
    const answer = await world.call("account delete", { account, files: "delete" });
    const { deletion } = Object(await world.call("account files", { account }));
    const during = contentIn(folder);
    chmodSync(path.join(folder, "trip"), 0o700);
    const held = { held: "file", name, folder, files: 1, bytes: expect.any(Number) };
    expect({ answer, deletion, during, gone: await isGone(world, account), left: existsSync(folder) }).toEqual({
      answer: { account, state: "deleting", classes: [...erasedClasses(...every), { name: "file", result: "held", cause: "fileError" }], files: held, kept: false },
      deletion: held,
      during: { [name]: "a letter" },
      gone: true,
      left: false,
    });
  });

  test("leaves one entry in the activity for a deletion that is sent again, before and after a restart, and one for each call that is refused or changes the choice", async () => {
    const { root, account, other, away, folder } = await accountsAt("files-activity", { saved: own });
    const entries = async (at: World) => {
      const attempts: ReadonlyArray<{ readonly action: string; readonly target: unknown; readonly files?: unknown; readonly outcome: unknown }> = Object(await at.call("activity device", {})).attempts;
      return attempts.flatMap((entry) => (entry.action === "account delete" ? [[entry.target, entry.files, entry.outcome]] : [])).toReversed();
    };
    const world = await disconnectedAt(root, account);
    await world.call("account delete", { account: other, files: "keep" });
    renameSync(folder, away);
    await world.call("account delete", { account, files: "delete" });
    await world.call("account delete", { account, files: "keep" });
    await world.call("account delete", { account, files: "keep" });
    const before = await entries(world);
    await world.close();
    const next = await worldAt(root);
    await next.call("account delete", { account, files: "keep" });
    const expected = [
      [other, "keep", { kind: "failed", error: "InputInvalid" }],
      [account, "delete", { kind: "returned", state: "deleting", held: ["file"] }],
      [account, "keep", { kind: "returned", state: "erased", held: [] }],
    ];
    expect({ before, after: await entries(next) }).toEqual({ before: expected, after: expected });
  });

  test("refuses an account that is connected or that nobody knows, and leaves every file", async () => {
    const { root, account, folder } = await accountsAt("files-connected", { saved: own });
    const world = await worldAt(root);
    const refused = await Promise.all([account, "nobody", ".."].flatMap((named) => (["delete", "keep"] as const).map((files) => world.call("account delete", { account: named, files }))));
    expect({ refused, files: contentIn(folder), state: await world.stateOf(account) }).toEqual({ refused: Array.from({ length: 6 }, () => refusedAt("/account")), files: own, state: "Active" });
  });

  test("puts no folder and no name of a file into the log while it waits", async () => {
    const { root, account, folder, away } = await accountsAt("files-log", { saved: own });
    const world = await disconnectedAt(root, account, { retry });
    renameSync(folder, away);
    await world.call("account delete", { account, files: "delete" });
    await Bun.sleep(200);
    expect(world.logs.filter((line) => [mirrorLayout(root).media, ...Object.keys(own)].some((secret) => line.includes(secret)))).toEqual([]);
  });
});

describe("an installation whose only account was deleted with its files kept", () => {
  test("starts without a message about a lost store, lists no account, and takes a new one", async () => {
    const root = scratch("files-only");
    privateOnWindows(root);
    const [account = ""] = await joinedIn(root, 1);
    await saveIn(root, account, own);
    const world = await disconnectedAt(root, account);
    await world.call("account delete", { account, files: "keep" });
    await world.close();
    const next = await worldAt(root);
    const seen = { listed: Object(await next.call("account list", {})).accounts, lost: next.logs.filter((line) => /unavailable|StoreMissing/u.test(line)) };
    await next.close();
    const engine = await engineAt(root);
    const added = await connect(root, engine, "bob");
    const known = (await engine.known()).map((row) => [row.account, row.held?._tag]);
    await engine.close();
    expect({ seen, known, files: contentIn(folderIn(root, account)) }).toEqual({ seen: { listed: [], lost: [] }, known: [[account, "Erased"], [added, "Active"]], files: own });
  });
});

describe("the start of the engine", () => {
  test("removes a part without a record and leaves the files of the person", async () => {
    const { root, account, folder } = await accountsAt("files-parts", { placed: { ...persons, [`.parts/${"a".repeat(20)}`]: "a part" } });
    await worldAt(root);
    expect(contentIn(folderIn(root, account))).toEqual(persons);
    expect(existsSync(folder)).toBe(true);
  });
});

describe("account open-folder", () => {
  const openedAt = (world: World, account: string) => world.call("account open-folder", { account });

  test("sends the folder of a connected account, and of one that was erased with keep, before and after a restart", async () => {
    const { root, account, folder } = await accountsAt("folder-open", { saved: own });
    const world = await worldAt(root);
    const answers = [await openedAt(world, account)];
    await world.call("account disconnect", { account });
    await world.call("account delete", { account, files: "keep" });
    answers.push(await openedAt(world, account));
    await world.close();
    const next = await worldAt(root);
    answers.push(await openedAt(next, account));
    expect({ answers, asked: [...world.asked, ...next.asked] }).toEqual({ answers: [1, 2, 3].map(() => ({ result: "opened" })), asked: [folder, folder, folder] });
  });

  test.each([
    [Effect.succeed({ result: "failed" as const }), { result: "failed" }],
    [Effect.succeed({ result: "unreachable" as const }), { result: "unreachable" }],
    [Effect.fail({ _tag: "DesktopAppNotRunning" as const }), "DesktopAppNotRunning"],
  ])("returns the answer of the app unchanged", async (opens, expected) => {
    const { root, account } = await accountsAt("folder-answer", { saved: own });
    expect(await openedAt(await worldAt(root, { opens }), account)).toEqual(expected);
  });

  test("refuses a selector that no account has, and asks the app nothing", async () => {
    const { root } = await accountsAt("folder-unknown", { saved: own });
    const world = await worldAt(root);
    const answers = [];
    for (const named of ["nobody", "..", ".", "/", "\\", "../..", ""]) answers.push(await openedAt(world, named));
    expect({ answers, asked: world.asked }).toEqual({ answers: Array.from({ length: 7 }, () => refusedAt("/account")), asked: [] });
  });

  test("refuses a link in the place of the folder, and asks the app nothing", async () => {
    const { root, account, folder, away } = await accountsAt("folder-link", { saved: own });
    const world = await worldAt(root);
    renameSync(folder, away);
    symlinkSync(away, folder, "junction");
    expect({ answer: await openedAt(world, account), asked: world.asked }).toEqual({ answer: refusedAt("/account"), asked: [] });
  });

  test("answers unreachable for a folder that is gone, asks the app nothing and makes no folder", async () => {
    const { root, account, folder, away } = await accountsAt("folder-gone", { saved: own });
    const world = await worldAt(root);
    renameSync(folder, away);
    expect({ answer: await openedAt(world, account), asked: world.asked, made: existsSync(folder) }).toEqual({ answer: { result: "unreachable" }, asked: [], made: false });
  });
});
