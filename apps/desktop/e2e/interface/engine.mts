import { Database } from "bun:sqlite";
import { mkdirSync, readdirSync, rmSync } from "node:fs";
import path from "node:path";
import { type LeaseCheck, ReplyLost } from "@ownmcp.dev/core/executor";
import { ready, unavailable } from "../../../../packages/mirror/credential.ts";
import { Effect, Layer } from "effect";
import { registryFile } from "../../../engine/src/account-registry.ts";
import { journalIn } from "../../../engine/src/clients/layer.ts";
import { AccountLease } from "../../../engine/src/dispatch.ts";
import { privateOnWindows } from "../../../engine/test/configurator-fixture.ts";
import { connectEngineAt, heldClock, scriptedBrowser } from "../../../engine/test/connect-engine.ts";
import { mirrorLayout } from "../../../engine/src/mirror-layout.ts";
import { gate } from "../../../engine/test/registered-accounts.ts";
import { entryOf, standInRegistry } from "../../../engine/test/stand-in-registry.ts";
import { type Engine, engineAt, personOf, prepareFor } from "../../../engine/test/saved-accounts.ts";
import { fixtureRecipe, integration } from "../../../engine/test/platform-engine.ts";
import { fileCredentials, nativeCarrier } from "../../../engine/test/mirror-start.ts";
import { chromeOnSite, chromesIn } from "./chrome.mts";
import { useDevice } from "./device.mts";
import type { Held, Listening, Order, SeededState, Start } from "./start.ts";
import { installationAt } from "../../../engine/test/stdio-arguments.ts";

const { root, accounts, chrome, registry, ...start }: Start = JSON.parse(process.argv[2] ?? "");

const seed = async (engine: Engine, label: string, state: SeededState) => {
  const published = await engine.run(engine.saved.publish(await prepareFor(root, engine, label), { ...personOf(label), bindings: [...fixtureRecipe.origins.keys()].map((origin) => ({ origin, subject: label })) }, "several", label));
  if (published._tag !== "Connected") throw new Error(`The account ${label} ended with ${published._tag}.`);
  const { account, connection } = published;
  switch (state) {
    case "active":
      return;
    case "paused":
      return engine.run(engine.registry.apply(account, { _tag: "Pause" }));
    case "signedOut":
      return engine.run(engine.registry.apply(account, { _tag: "SignedOutSeen", connection }));
    case "disconnected":
      return engine.disconnect(account);
  }
};

type Hold = { readonly kind: Held; readonly gate: ReturnType<typeof gate>; account?: string; closed: boolean };

const gates = () => {
  let hold: Hold | undefined;
  const replied = (kind: Held, account: string, operation: string) =>
    Effect.suspend(() => {
      const held = hold;
      if (held === undefined || held.kind !== kind || held.account !== undefined) return Effect.void;
      held.account = account;
      return Effect.andThen(held.gate.wait, Effect.suspend(() => (held.closed ? Effect.fail(new ReplyLost({ operation })) : Effect.void)));
    });
  const browserClosed = (account: string) =>
    Effect.sync(() => {
      if (hold === undefined || hold.account !== account) return;
      hold.closed = true;
      hold.gate.open();
    });
  return {
    through: (lease: ReturnType<typeof scriptedBrowser>["lease"]) =>
      Layer.effect(AccountLease)(
        Effect.map(AccountLease, (inner) => ({
          ...inner,
          retire: (account: string) => Effect.andThen(inner.retire(account), browserClosed(account)),
          leaseOf: (account: string) => ({
            acquire: (origin: string, check: LeaseCheck) =>
              Effect.map(inner.leaseOf(account).acquire(origin, check), ({ prepare, read, write }) => ({
                prepare,
                read: (request: Parameters<typeof read>[0]) => Effect.tap(read(request), () => replied("read", account, request.operation)),
                write: (request: Parameters<typeof write>[0]) => Effect.tap(write(request), () => replied("write", account, request.operation)),
              })),
          }),
        })),
      ).pipe(Layer.provide(lease)),
    hold: (kind: Held) => {
      hold = { kind, gate: gate(), closed: false };
      console.log("held");
      void hold.gate.reached.then(() => console.log("reached"));
    },
    release: () => hold?.gate.open(),
  };
};

privateOnWindows(root);

const device = useDevice(JSON.parse(process.argv[3] ?? ""));

const seeds = Object.entries(accounts);

if (seeds.length > 0) {
  const engine = await engineAt(root);
  for (const [label, state] of seeds) await seed(engine, label, state);
  await engine.close();
}

const requests = gates();
const browser = scriptedBrowser(root);
let { trouble } = start;

if (trouble === "newer") {
  const list = new Database(registryFile(root));
  list.run("PRAGMA user_version = 99");
  list.close();
}

const noRoom = { code: 10, extendedCode: 4874, errno: 4874, osErrno: process.platform === "win32" ? 112 : 28, operation: "verify" };

const openExisting: typeof nativeCarrier.openExisting = (file, key) => {
  if (trouble === "full") throw Object.assign(new Error("disk I/O error"), noRoom);
  return nativeCarrier.openExisting(file, key);
};

const standsStill = (seconds: number) => {
  Bun.sleepSync(seconds * 1_000);
  console.log("moves again");
};

let nextCommitTakes = 0;

const executed = (_file: string, statement: string) => {
  if (statement !== "COMMIT" || nextCommitTakes === 0) return;
  const seconds = nextCommitTakes;
  nextCommitTakes = 0;
  standsStill(seconds);
};

const endpointIn = path.join(root, "run");
mkdirSync(endpointIn, { recursive: true, mode: 0o700 });

const startingAt = async (at: string) => {
  const { clock, pass } = heldClock(Number.POSITIVE_INFINITY);
  await pass((Date.parse(at) - Date.now()) / 1_000);
  return { clock };
};

const site = chrome ? await chromeOnSite(root) : undefined;
const published = standInRegistry(path.join(root, "registry"));
const engine = await connectEngineAt(
  root,
  site?.browser ?? { lease: requests.through(browser.lease) },
  { ...site?.options, ...(registry ? { shell: published.shell } : {}), ...(start.at === null ? {} : await startingAt(start.at)), endpointIn, fixture: { carrier: { ...nativeCarrier, openExisting }, executed, unavailable: () => trouble === "locked", cause: "ItemLocked", credentials: { ...fileCredentials(root), keyring: Effect.sync(() => (trouble === "locked" ? unavailable("ItemLocked") : ready)) } } },
);

const signIn = async (subject: string, account: string | undefined) => {
  const attempt = await engine.start(account === undefined ? { integration, label: subject } : { account });
  await engine.waits(attempt);
  browser.signsIn(subject);
  browser.closes();
  const reply = await engine.ends(attempt);
  if (!("state" in reply) || reply.state !== "connected") throw new Error(`The sign-in ended with ${JSON.stringify(reply)}.`);
  return reply.account;
};

const blockersOf = (account: string) => {
  const directory = mirrorLayout(root).directoryOf(account);
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? [path.join(directory, entry.name, "mirror.db-journal")] : []));
};

const inJournal = (statement: string) => {
  const journal = new Database(journalIn(root));
  journal.run("PRAGMA busy_timeout = 10000");
  const { changes } = journal.run(statement);
  journal.close();
  if (changes !== 1) throw new Error(`The journal of the assistants changed ${changes} rows.`);
};

device.reaches(engine.target.path);
console.log(JSON.stringify({ endpoint: engine.target.path, installation: installationAt(root) } satisfies Listening));
for await (const line of console) {
  if (line === "") continue;
  const order: Order = JSON.parse(line);
  switch (order.do) {
    case "hold":
      requests.hold(order.kind);
      break;
    case "release":
      requests.release();
      break;
    case "mend":
      trouble = null;
      console.log("mended");
      break;
    case "publish":
      published.publish([entryOf("1.0.0")]);
      console.log("published");
      break;
    case "signIn":
      console.log(await signIn(order.subject, order.account));
      break;
    case "block":
      for (const blocker of blockersOf(order.account)) mkdirSync(path.join(blocker, "inner"), { recursive: true });
      console.log("blocked");
      break;
    case "unblock":
      for (const blocker of blockersOf(order.account)) rmSync(blocker, { recursive: true, force: true });
      console.log("unblocked");
      break;
    case "person":
      await site?.signsIn(order.person);
      console.log("done");
      break;
    case "askToWait":
      await site?.asksToWait(order.seconds);
      console.log("done");
      break;
    case "signOut":
      await site?.signsOut();
      console.log("done");
      break;
    case "claimEntry":
      inJournal("INSERT INTO claim (os_user, scope, path, alias, operation, program) SELECT os_user, scope, path, alias, id, program FROM operation WHERE program = 'claude-code' ORDER BY at DESC LIMIT 1");
      console.log("claimed");
      break;
    case "releaseEntry":
      inJournal("DELETE FROM claim");
      console.log("released");
      break;
    case "breakOffConnect":
      inJournal("UPDATE operation SET phase = 'unresolved', outcome = 'absent', reported = 0 WHERE id = (SELECT id FROM operation WHERE program = 'claude-code' AND kind = 'connect' ORDER BY at DESC LIMIT 1)");
      console.log("broken off");
      break;
    case "standStill":
      console.log(`stands from ${order.from}`);
      if (order.from === "now") standsStill(order.seconds);
      else nextCommitTakes = order.seconds;
      break;
    case "countChromes":
      console.log(String(await chromesIn(root)));
      break;
    case "minuteLater":
      site?.pass(61);
      console.log("done");
      break;
  }
}
requests.release();
await engine.stop();
await site?.close();
process.exit(0);
