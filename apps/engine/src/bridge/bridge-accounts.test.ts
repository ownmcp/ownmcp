import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { Effect, Result } from "effect";
import { probeDeclared } from "../../test/bridge/bridged-engine.ts";
import { bridge } from "../../test/bridge/library.ts";
import { type PersonEngine, personEngine, wordOf } from "../../test/bridge/person-engine.ts";
import { inFile } from "../../test/bridge/saved.ts";
import { settled } from "../../test/bridge/worker.ts";
import { callAction } from "../../test/platform-engine.ts";
import { inFenceFile } from "../../test/saved-accounts.ts";
import { guestWith } from "../../test/scripted-steps.ts";

const sessionWith = (token: string) => ({ format: 2, site: "", keys: { token } });

const identitiesIn = ({ root }: PersonEngine) => inFenceFile(root, "SELECT account, folder, label FROM identity").map(([account, folder, label]) => ({ account: String(account), folder: String(folder), label }));

const folderOf = (engine: PersonEngine, account: string) => identitiesIn(engine).find((held) => held.account === account)?.folder ?? "";

const foldersLeft = ({ root }: PersonEngine) => {
  const directory = path.join(root, "bridge-accounts");
  return existsSync(directory) ? readdirSync(directory).map((name) => Buffer.from(name, "hex").toString("utf8")) : [];
};

const signIns = (engine: PersonEngine) => engine.notes().filter((note) => note.startsWith("signs in"));

describe("a person who signs in to a bridge", () => {
  test("gets one account with the session, the same one with the new session the next time, and another person gets another one", async () => {
    const engine = await personEngine();
    const account = await engine.connected("site/alice", "one");
    const first = { running: engine.running(), session: await engine.sessionOf(account), keys: await engine.asks(account, "keys") };
    const again = await engine.connected("site/alice", "two", { integration: bridge, label: "Another label" });
    const second = { running: engine.running(), session: await engine.sessionOf(account), keys: await engine.asks(account, "keys"), known: identitiesIn(engine).length };
    const other = await engine.connected("site/bob", "three");
    expect({ first, again, second, isOther: other !== account, left: await engine.sessionOf(account), others: await engine.sessionOf(other), folders: foldersLeft(engine).toSorted() }).toEqual({
      first: { running: [], session: sessionWith("one"), keys: ["token"] },
      again: account,
      second: { running: [], session: sessionWith("two"), keys: ["token"], known: 1 },
      isOther: true,
      left: sessionWith("two"),
      others: sessionWith("three"),
      folders: identitiesIn(engine).map(({ folder }) => folder).toSorted(),
    });
  }, 60_000);

  test("is refused before a worker starts when the bridge has one account", async () => {
    const engine = await personEngine({ declared: { [bridge]: { ...probeDeclared, accounts: "one" } } });
    const account = await engine.connected("site/alice", "one");
    const started = engine.pids().length;
    const refused = await Effect.runPromise(Effect.flip(engine.connects.start({ integration: bridge })));
    expect({ refused: refused._tag, started: engine.pids().length - started, session: await engine.sessionOf(account) }).toEqual({ refused: "AccountLimitReached", started: 0, session: sessionWith("one") });
  }, 60_000);

  test.each([
    ["does not manage", "GrantDenied", "one"],
    ["manages", "connected", "two"],
  ] as const)("through an assistant that %s the account ends with %s", async (rights, word, token) => {
    const engine = await personEngine();
    const account = await engine.connected("site/alice", "one");
    const seen = await engine.signs("site/alice", "two", { integration: bridge }, guestWith("work", rights === "manages" ? [account] : []));
    expect({ seen: wordOf(seen), session: await engine.sessionOf(account), isFree: await engine.isFree(account), folders: foldersLeft(engine), known: identitiesIn(engine).length }).toEqual({
      seen: word,
      session: sessionWith(token),
      isFree: true,
      folders: [folderOf(engine, account)],
      known: 1,
    });
  }, 60_000);

  test("through an assistant gets the account without a connection back, and the assistant gets no name of it", async () => {
    const engine = await personEngine();
    const account = await engine.connected("site/alice", "one", { integration: bridge, label: "Alice at work" });
    await engine.act("account disconnect", account);
    const guest = guestWith("work", []);
    const { attempt, step } = await engine.begins({ integration: bridge }, guest);
    await engine.answers(attempt, step, "site/alice", "two");
    const person = await engine.ends(attempt);
    expect({ person, assistant: await Effect.runPromise(engine.connects.followFor(guest, attempt)), session: await engine.sessionOf(account) }).toEqual({ person: { state: "connected", attempt, account }, assistant: { state: "connected", attempt }, session: sessionWith("two") });
  }, 60_000);

  test.each([
    ["the same assistant, which still does not manage the account,", "work", false, "GrantDenied"],
    ["the same assistant, which manages the account by now,", "work", true, "opening"],
    ["another assistant, which manages the account,", "home", true, "opening"],
  ] as const)("is refused to an assistant, and the next start of %s", async (_, profile, manages, word) => {
    const engine = await personEngine();
    const account = await engine.connected("site/alice", "one");
    const first = wordOf(await engine.signs("site/alice", "two", { integration: bridge }, guestWith("work", [])));
    const next = await Effect.runPromise(Effect.result(engine.connects.startFor(guestWith(profile, manages ? [account] : []), { integration: bridge })));
    expect({ first, next: Result.isSuccess(next) ? next.success.state : next.failure, named: JSON.stringify(next).includes(account) }).toEqual({ first: "GrantDenied", next: word === "opening" ? word : { _tag: word }, named: false });
  }, 60_000);

  test("gets the account without a connection back with its selector and label", async () => {
    const engine = await personEngine();
    const account = await engine.connected("site/alice", "one", { integration: bridge, label: "Alice at work" });
    await engine.act("account disconnect", account);
    const gone = await engine.sessionOf(account);
    const again = await engine.connected("site/alice", "two");
    expect({ gone, again, label: identitiesIn(engine).map(({ label }) => label), session: await engine.sessionOf(account), keys: await engine.asks(account, "keys") }).toEqual({ gone: { keys: {} }, again: account, label: ["Alice at work"], session: sessionWith("two"), keys: ["token"] });
  }, 60_000);

  test("leaves nothing of a failed sign-in, and the next one begins empty", async () => {
    const engine = await personEngine();
    const account = await engine.connected("site/alice", "one");
    const { attempt, step } = await engine.begins();
    const during = engine.running().length;
    await engine.answers(attempt, step, "site/nobody", "two");
    const failed = wordOf(await engine.ends(attempt));
    const isGone = await settled(() => foldersLeft(engine).length === 1 && engine.running().length === 0);
    const next = await engine.begins();
    await Effect.runPromise(engine.connects.cancel(next.attempt));
    const isOver = await settled(() => foldersLeft(engine).length === 1 && engine.running().length === 0);
    expect({ during, failed, isGone, isOver, notes: signIns(engine), known: identitiesIn(engine).length, folders: foldersLeft(engine), session: await engine.sessionOf(account), answer: await engine.asks(account) }).toEqual({
      during: 1,
      failed: "refused",
      isGone: true,
      isOver: true,
      notes: ["signs in with  ", "signs in with  ", "signs in with  "],
      known: 1,
      folders: [account],
      session: sessionWith("one"),
      answer: 1,
    });
  }, 60_000);

  test("reads the canary of the value and of the session in no state, error, log line or Activity row", async () => {
    const engine = await personEngine();
    const heard = [];
    heard.push(await engine.signs("site/alice", "canary-first"));
    const account = identitiesIn(engine)[0]?.account ?? "";
    heard.push(await engine.signs("site/nobody", "canary-failed"), await engine.signs("site/bob", "canary-other", { account }), await engine.signs("site/alice", "canary-repaired", { account }));
    const activity = await callAction(engine.endpoint, "activity device", {});
    await engine.asks(account);
    await engine.stop();
    expect({ words: heard.map(wordOf), leaked: JSON.stringify([heard, activity, engine.logs]).includes("canary"), session: await engine.sessionOf(account) }).toMatchObject({ words: ["connected", "refused", "AccountIdentityMismatch", "connected"], leaked: false, session: { keys: { token: "canary-repaired" } } });
  }, 60_000);
});

describe("a repair of an account of a bridge", () => {
  test("gets a copy of the session, connects the same person, and leaves the account alone for any other one", async () => {
    const engine = await personEngine();
    const account = await engine.connected("site/alice", "one", { integration: bridge, label: "Alice at work" });
    await engine.asks(account);
    const others = [];
    for (const name of ["site/bob", "elsewhere/alice", "site/nobody"]) others.push(wordOf(await engine.signs(name, "wrong", { account })));
    await settled(() => foldersLeft(engine).length === 1);
    const between = { session: await engine.sessionOf(account), isFree: await engine.isFree(account), folders: foldersLeft(engine) };
    const same = await engine.signs("site/alice", "two", { account });
    const notes = signIns(engine).slice(1);
    const called = { keys: await engine.asks(account, "keys"), session: await engine.sessionOf(account) };
    expect({ others, between, same, notes, called, known: identitiesIn(engine), folders: foldersLeft(engine) }).toMatchObject({
      others: ["AccountIdentityMismatch", "AccountIdentityMismatch", "refused"],
      between: { isFree: true, folders: [account] },
      same: { state: "connected", account },
      called: { keys: ["end", "token"], session: { format: 2, site: "", keys: { end: "savedsaved", token: "two" } } },
      known: [{ account, label: "Alice at work" }],
      folders: [folderOf(engine, account)],
    });
    expect(folderOf(engine, account)).not.toBe(account);
    expect(between.session).toMatchObject({ keys: { token: "one" } });
    expect(notes).toEqual(["saved", "saved", "saved", "savedsaved"].map((end) => `signs in with end=${end} token=one `));
  }, 60_000);

  test("of an account without a connection begins empty and connects it", async () => {
    const engine = await personEngine();
    const account = await engine.connected("site/alice", "one");
    await engine.act("account disconnect", account);
    const seen = await engine.signs("site/alice", "two", { account });
    expect({ seen: wordOf(seen), notes: signIns(engine).slice(1), session: await engine.sessionOf(account), keys: await engine.asks(account, "keys") }).toEqual({ seen: "connected", notes: ["signs in with  "], session: sessionWith("two"), keys: ["token"] });
  }, 60_000);

  test("connects the only account of a bridge that has one", async () => {
    const engine = await personEngine({ declared: { [bridge]: { ...probeDeclared, accounts: "one" } } });
    const account = await engine.connected("site/alice", "one");
    expect({ seen: wordOf(await engine.signs("site/alice", "two", { account })), session: await engine.sessionOf(account) }).toEqual({ seen: "connected", session: sessionWith("two") });
  }, 60_000);

  test("without a known person starts no worker", async () => {
    const engine = await personEngine({ integrations: [bridge], saved: sessionWith("one") });
    const [account = ""] = engine.accounts;
    inFenceFile(engine.root, `DELETE FROM identity WHERE account = '${account}'`);
    const { seen } = await engine.begins({ account });
    expect({ seen: wordOf(seen), started: engine.pids().length, session: await engine.sessionOf(account) }).toEqual({ seen: "AccountIdentityUnverified", started: 0, session: sessionWith("one") });
  }, 60_000);

  test("brings a session of an older format to the newest one before the bridge reads it", async () => {
    const engine = await personEngine();
    const account = await engine.connected("site/alice", "one");
    await inFile(engine.root, account, (sql) => sql`UPDATE bridge_session SET value = 1 WHERE kind = 'format'`);
    const seen = await engine.signs("site/alice", "two", { account });
    expect({ seen: wordOf(seen), notes: signIns(engine).slice(1), session: await engine.sessionOf(account) }).toEqual({ seen: "connected", notes: ["signs in with session= 2 token=one "], session: { format: 2, site: "", keys: { session: " 2", token: "two" } } });
  }, 60_000);

  test("is cancelled by the engine when the account is disconnected while it waits at a step", async () => {
    const engine = await personEngine();
    const account = await engine.connected("site/alice", "one");
    const { attempt } = await engine.begins({ account });
    await engine.act("account disconnect", account);
    expect({ seen: await engine.ends(attempt), running: engine.running(), session: await engine.sessionOf(account), next: await engine.asks(account) }).toMatchObject({ seen: { state: "cancelled", by: "engine" }, running: [], session: { keys: {} }, next: "SessionUnavailable" });
  }, 60_000);

  test("of an account without a connection is cancelled by the engine when the same person is added beside it, and the account answers", async () => {
    const engine = await personEngine();
    const account = await engine.connected("site/alice", "one");
    await engine.act("account disconnect", account);
    const repair = await engine.begins({ account });
    const added = await engine.connected("site/alice", "two");
    expect({ added, answer: await engine.asks(account), repair: await engine.ends(repair.attempt), session: await engine.sessionOf(account) }).toMatchObject({ added: account, answer: 1, repair: { state: "cancelled", by: "engine" }, session: sessionWith("two") });
  }, 60_000);

  test("is cancelled by the engine when the same person is added beside it, and the next call starts a worker with the new session", async () => {
    const engine = await personEngine();
    const account = await engine.connected("site/alice", "one");
    const repair = await engine.begins({ account });
    const added = await engine.connected("site/alice", "two");
    expect({ added, repair: await engine.ends(repair.attempt), keys: await engine.asks(account, "keys"), session: await engine.sessionOf(account), folder: folderOf(engine, account) !== account, folders: foldersLeft(engine) }).toMatchObject({
      added: account,
      repair: { state: "cancelled", by: "engine" },
      keys: ["token"],
      session: sessionWith("two"),
      folder: true,
      folders: [folderOf(engine, account)],
    });
  }, 60_000);
});

describe("the private folder of an account that was signed in again", () => {
  test("is the only one, and a deletion of the account leaves none", async () => {
    const engine = await personEngine();
    const account = await engine.connected("site/alice", "one");
    await engine.connected("site/alice", "two");
    const folder = folderOf(engine, account);
    const before = { folders: foldersLeft(engine), has: engine.filesOf(folder) };
    await Effect.runPromise(engine.lease.forget(account));
    expect({ before, isReplaced: folder !== account, after: foldersLeft(engine) }).toEqual({ before: { folders: [folder], has: true }, isReplaced: true, after: [] });
  }, 60_000);
});

test("a session that was saved beside another private folder starts no worker and asks for a new sign-in, which begins empty", async () => {
  const engine = await personEngine();
  const account = await engine.connected("site/alice", "one");
  await inFile(engine.root, account, (sql) => sql`UPDATE bridge_session SET value = 'another' WHERE kind = 'folder'`);
  const before = engine.pids().length;
  const answer = await engine.asks(account);
  const refused = { answer, state: (await Effect.runPromise(engine.connections.health(account)))?.state, started: engine.pids().length - before };
  const seen = await engine.signs("site/alice", "two", { account });
  expect({ refused, seen: wordOf(seen), notes: signIns(engine).slice(1), keys: await engine.asks(account, "keys") }).toEqual({ refused: { answer: "SessionUnavailable", state: "signed_out", started: 0 }, seen: "connected", notes: ["signs in with  "], keys: ["token"] });
}, 60_000);
